// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WebAssembly-Ready Hybrid Electromagnetic Transient (EMT) Companion Solver.
 *
 * Implements Dommel's Algorithm with:
 * - Implicit Trapezoidal companion circuits for R, L, C
 * - Bergeron multi-phase traveling wave transmission lines
 * - Critical Damping Adjustment (CDA) for chatter elimination
 * - Norton Equivalent Predictor for Black-Box FMI 2.0/3.0 Co-Simulation FMUs
 */

import { CsmfControlGraph, type CsmfBlockConfig } from "./elements/csmf-controls.js";
import {
  createFdLineState,
  createModalFdLineState,
  type FdLineState,
  type FrequencyDependentLineConfig,
  type ModalThreePhaseFdLineConfig,
  type ModalThreePhaseFdLineState,
} from "./elements/frequency-dependent-line.js";
import {
  createInductionMachineState,
  type InductionMachineConfig,
  type InductionMachineState,
} from "./elements/induction-machine.js";
import {
  createConverterBridgeState,
  type ConverterBridgeConfig,
  type ConverterBridgeState,
} from "./elements/power-electronics.js";
import {
  createSaturableTransformerState,
  type SaturableTransformerConfig,
  type SaturableTransformerState,
} from "./elements/saturable-transformer.js";
import {
  createSurgeArresterState,
  type SurgeArresterConfig,
  type SurgeArresterState,
} from "./elements/surge-arrester.js";
import {
  createSynchronousMachineState,
  type SynchronousMachineConfig,
  type SynchronousMachineState,
} from "./elements/synchronous-machine.js";
import { initializePhasorSteadyState, isSeriesRlcBranch, type SeriesRlcBranchState } from "./phasor-init.js";
import type {
  BergeronLineState,
  BreakerPoleState,
  EmtSimulationResult,
  EmtSolverOptions,
  FaultKind,
  FmuIbrState,
  RlcBranchState,
  SequenceWaveform,
  ThreePhaseWaveform,
  TransformerWindingState,
} from "./types.js";
import { WasmEmtBridge } from "./wasm-emt-bridge.js";

/**
 * Complete network topology, apparatus parameters, protection/switching schedules,
 * and control block definitions for an Electromagnetic Transient (EMT) power system study.
 */
export interface EmtCircuitDefinition {
  /** Ordered list of bus names in the network (`"0"`, `"GND"`, or `"GROUND"` denotes the reference ground node). */
  buses: string[];
  /** Lumped series/shunt RLC branches with optional zero-sequence ($R_0, L_0, C_0$) mutual coupling parameters. */
  rlc: {
    /** Unique branch identifier. */
    id: string;
    /** Sending-end bus name. */
    from: string;
    /** Receiving-end bus name. */
    to: string;
    /** Positive-sequence resistance $R_1$ ($\Omega$). */
    r?: number | undefined;
    /** Positive-sequence inductance $L_1$ ($\text{H}$). */
    l?: number | undefined;
    /** Positive-sequence capacitance $C_1$ ($\text{F}$). */
    c?: number | undefined;
    /** Zero-sequence resistance $R_0$ ($\Omega$). */
    r0?: number | undefined;
    /** Zero-sequence inductance $L_0$ ($\text{H}$). */
    l0?: number | undefined;
    /** Zero-sequence capacitance $C_0$ ($\text{F}$). */
    c0?: number | undefined;
  }[];
  /** Two-winding power transformers with off-nominal turns ratios and three-phase vector group connections. */
  transformers?:
    | {
        /** Unique transformer identifier. */
        id: string;
        /** Primary bus name (alias for `primaryBus`). */
        fromBus?: string | undefined;
        /** Secondary bus name (alias for `secondaryBus`). */
        toBus?: string | undefined;
        /** Primary winding bus name. */
        primaryBus?: string | undefined;
        /** Secondary winding bus name. */
        secondaryBus?: string | undefined;
        /** Three-phase rated apparent power ($\text{MVA}$). */
        mvaRating: number;
        /** Primary winding rated line-to-line voltage ($\text{kV}$). */
        primaryKv: number;
        /** Secondary winding rated line-to-line voltage ($\text{kV}$). */
        secondaryKv: number;
        /** Leakage reactance in per-unit on the transformer rating base. */
        leakageReactancePu: number;
        /** Three-phase winding connection vector group (default: `"Yg-Yg"`). */
        windingConnection?: "Yg-Yg" | "Yg-D" | "D-Yg" | "D-D" | undefined;
      }[]
    | undefined;
  /** AC circuit breakers with current zero-crossing arc extinction, current chopping, and single-pole tripping. */
  breakers?:
    | {
        /** Unique breaker identifier. */
        id: string;
        /** Sending-end bus name. */
        from: string;
        /** Receiving-end bus name. */
        to: string;
        /** Initial contact state at $t = 0$ (default: `true`). */
        closedInitially?: boolean | undefined;
        /** Scheduled trip command time ($\text{s}$); poles open at the next current zero-crossing. */
        openTimeSec?: number | undefined;
        /** Scheduled close/reclose command time ($\text{s}$). */
        closeTimeSec?: number | undefined;
        /** Closed-contact resistance ($\Omega$, default: `1e-3`). */
        rClosedOhm?: number | undefined;
        /** Open-contact insulation resistance ($\Omega$, default: `1e9`). */
        rOpenOhm?: number | undefined;
        /** Instantaneous current chopping threshold ($\text{A}$, default: `0.5`). */
        choppingCurrentAmp?: number | undefined;
        /** Phase pole(s) affected by the trip command (default: `"ALL"`). */
        singlePoleTripPhase?: "A" | "B" | "C" | "ALL" | undefined;
        /** Ideal diode: closes when from-to voltage is positive, opens when its current reverses. */
        diode?: boolean | undefined;
      }[]
    | undefined;
  /** Distributed-parameter Bergeron traveling-wave transmission lines. */
  transmissionLines?:
    | {
        /** Unique transmission line identifier. */
        id: string;
        /** Sending-end bus name. */
        from: string;
        /** Receiving-end bus name. */
        to: string;
        /** Line length ($\text{km}$). */
        lengthKm: number;
        /** Series resistance per unit length ($\Omega/\text{km}$). */
        rPerKm?: number | undefined;
        /** Series inductance per unit length ($\text{H}/\text{km}$). */
        lPerKm?: number | undefined;
        /** Shunt capacitance per unit length ($\text{F}/\text{km}$). */
        cPerKm?: number | undefined;
      }[]
    | undefined;
  /** Single-phase Frequency-Dependent Phase Model (FDPM) transmission lines. */
  fdLines?: FrequencyDependentLineConfig[] | undefined;
  /** Three-phase modal-domain (Clarke/Karrenbauer) frequency-dependent transmission lines. */
  modalFdLines?: ModalThreePhaseFdLineConfig[] | undefined;
  /** Nonlinear saturable-core transformers with piecewise flux-current magnetization characteristics. */
  saturableTransformers?: SaturableTransformerConfig[] | undefined;
  /** Metal-Oxide Varistor (MOV) gapless surge arresters. */
  surgeArresters?: SurgeArresterConfig[] | undefined;
  /** Full 6th-order subtransient synchronous generators with IEEE exciter, PSS, and turbine-governor controls. */
  synchronousMachines?: SynchronousMachineConfig[] | undefined;
  /** 4th-order dq-axis induction machine motors and generators. */
  inductionMachines?: InductionMachineConfig[] | undefined;
  /** Power-electronic Voltage-Source (VSC) and Line-Commutated (LCC) converter bridges. */
  converterBridges?: ConverterBridgeConfig[] | undefined;
  /** Black-box FMI 2.0/3.0 Inverter-Based Resource (IBR) co-simulation instances with PLL and IEEE 2800 LVRT support. */
  fmuInstances?:
    | {
        /** Unique FMU instance identifier. */
        id: string;
        /** Point of Interconnection (POI) bus name. */
        bus: string;
        /** Nameplate apparent power rating ($\text{MVA}$). */
        ratedMva: number;
        /** Rated terminal voltage ($\text{kV}$). */
        ratedKv: number;
        /** Active power dispatch setpoint ($\text{MW}$). */
        pSetpointMw?: number | undefined;
        /** Reactive power dispatch setpoint ($\text{MVAr}$). */
        qSetpointMvar?: number | undefined;
      }[]
    | undefined;
  /** Ideal or Norton-equivalent sinusoidal AC voltage sources. */
  sources?:
    | {
        /** Optional source identifier (defaults to `Source_<i>`). */
        id?: string | undefined;
        /** Connected bus name. */
        bus: string;
        /** Peak phase voltage magnitude ($\text{kV}$). */
        vPeakKv: number;
        /** Fundamental frequency ($\text{Hz}$). */
        freqHz: number;
        /** Initial phase angle at $t = 0$ ($\text{rad}$). */
        phaseRad?: number | undefined;
        /** Norton source conductance ($\text{S}$). */
        gSource?: number | undefined;
        /** Constant (DC) source of magnitude `vPeakKv`; frequency and phase are ignored. */
        dc?: boolean | undefined;
        /** Series source resistance ($\Omega$, inverted when `gSource` is omitted). */
        rSource?: number | undefined;
      }[]
    | undefined;
  /** Sinusoidal current sources; they only add to the RHS injection vector and never change the matrix. */
  currentSources?:
    | {
        /** Optional identifier (defaults to `CurrentSource_<i>`). */
        id?: string | undefined;
        /** Bus the current is injected into. */
        bus: string;
        /** Peak injected current ($\text{A}$, positive flows into the bus). */
        iPeakA: number;
        /** Fundamental frequency ($\text{Hz}$). */
        freqHz: number;
        /** Phase angle at $t = 0$ ($\text{rad}$). */
        phaseRad?: number | undefined;
      }[]
    | undefined;
  /** Time-switched balanced or unbalanced short-circuit faults. */
  faults?:
    | {
        /** Optional fault identifier (defaults to `Fault_<i>`). */
        id?: string | undefined;
        /** Faulted bus name. */
        bus: string;
        /** Fault inception time ($\text{s}$). */
        startSec: number;
        /** Fault duration before self-clearing ($\text{s}$). */
        durationSec: number;
        /** Fault arc/path resistance ($\Omega$, default: `1e-3`). */
        faultResistanceOhm?: number | undefined;
        /** Balanced or unbalanced fault type (`"3LG"`, `"SLG"`, `"LL"`, `"LLG"`, etc.). */
        faultType?: FaultKind | undefined;
      }[]
    | undefined;
  /** Continuous System Model Functions (CSMF) control and protection block diagram definitions. */
  csmfBlocks?: CsmfBlockConfig[] | undefined;
  /** Custom procedural Fortran script components (<segment name="Fortran"> / "Dsdyn"). */
  customFortranBlocks?:
    | {
        /** Unique component instance identifier. */
        id: string;
        /** User-friendly component name. */
        name?: string | undefined;
        /** Fortran state size for STORF (REAL). */
        numRealStates?: number | undefined;
        /** Fortran state size for STORI (INTEGER). */
        numIntStates?: number | undefined;
        /** Input port bindings: port name -> source electrical bus or control signal ID. */
        inputs?: { portName: string; sourceId?: string | undefined }[] | undefined;
        /** Output port bindings: port name -> target signal ID. */
        outputs?: { portName: string; targetId?: string | undefined }[] | undefined;
        /** Execution closure compiling Fortran AST into high-performance zero-allocation step. */
        step: (ctx: {
          time: number;
          dt: number;
          firstStep: boolean;
          inputs: (portName: string) => number;
          setOutput: (portName: string, value: number) => void;
          storf: Float64Array;
          stori: Int32Array;
        }) => void;
      }[]
    | undefined;
}

/** Internal runtime state for a single phase-to-ground or phase-to-phase fault conductance element. */
interface FaultElementState {
  /** Fault element identifier. */
  id: string;
  /** Primary faulted node index. */
  nodeA: number;
  /** Secondary faulted node index (`-1` for phase-to-ground, `>= 0` for phase-to-phase LL). */
  nodeB: number; // -1 for phase-to-ground, >= 0 for phase-to-phase (LL)
  /** Fault inception time ($\text{s}$). */
  startSec: number;
  /** Fault clearing time ($\text{s}$). */
  endSec: number;
  /** Fault conductance $G_{\text{fault}} = 1 / R_{\text{fault}}$ ($\text{S}$). */
  gFault: number;
  /** Whether the fault conductance is currently stamped into the nodal matrix $[G]$. */
  isActive: boolean;
}

/**
 * Electromagnetic Transient (EMT) nodal companion solver implementing Dommel's algorithm.
 *
 * Supports single-phase and full three-phase unbalanced networks, Bergeron and frequency-dependent
 * traveling-wave transmission lines, BBDF subsystem network tearing, Critical Damping Adjustment (CDA),
 * linear zero-crossing switching interpolation, within-step Newton-Raphson nonlinear iterations,
 * rotating machines, converter bridges, FMU IBR interfaces, and CSMF control graphs.
 */
export class EmtSolver {
  /** Resolved solver configuration options with all defaults populated. */
  private readonly options: Required<EmtSolverOptions>;
  /** Whether the solver is operating in full 3-phase (`ABC`) nodal expansion mode. */
  private readonly isThreePhase: boolean;
  /** Number of phases per bus (`3` in three-phase mode, `1` in single-phase mode). */
  private readonly nPhases: number;
  /** Lookup map from bus name to zero-based bus index. */
  private readonly busMap = new Map<string, number>();
  /** Ordered list of bus names in the circuit. */
  private readonly busNames: string[];
  /** Total number of non-ground buses in the circuit. */
  private readonly nBuses: number;
  /** Total number of electrical nodes (`nBuses * nPhases`). */
  private readonly nNodes: number;

  /** Per-phase trapezoidal companion states for lumped RLC branches. */
  private readonly rlcStates: RlcBranchState[] = [];
  /** Per-phase coupled transformer winding companion states. */
  private readonly xfmrWindings: TransformerWindingState[] = [];
  /** Per-pole circuit breaker states with zero-crossing arc extinction tracking. */
  private readonly breakerPoles: BreakerPoleState[] = [];
  /** Per-phase Bergeron traveling-wave transmission line states and circular delay buffers. */
  private readonly lineStates: BergeronLineState[] = [];
  /** Single-phase Frequency-Dependent Phase Model (FDPM) transmission line states. */
  private readonly fdLineStates: FdLineState[] = [];
  /** Three-phase modal frequency-dependent transmission line states. */
  private readonly modalFdLineStates: ModalThreePhaseFdLineState[] = [];
  /** Saturable-core transformer states with nonlinear flux-current characteristics. */
  private readonly satXfmrStates: SaturableTransformerState[] = [];
  /** Metal-Oxide Varistor (MOV) surge arrester states. */
  private readonly arresterStates: SurgeArresterState[] = [];
  /** 6th-order synchronous machine states. */
  private readonly syncMachineStates: SynchronousMachineState[] = [];
  /** 4th-order induction machine states. */
  private readonly indMachineStates: InductionMachineState[] = [];
  /** Power-electronic converter bridge states. */
  private readonly converterStates: ConverterBridgeState[] = [];
  /** Black-box FMI 2.0/3.0 Inverter-Based Resource (IBR) Norton equivalent states. */
  private readonly fmuStates: FmuIbrState[] = [];
  /** Sinusoidal Norton equivalent AC voltage source states. */
  private readonly sources: {
    id: string;
    node: number;
    vPeakKv: number;
    omega: number;
    phase: number;
    gSource: number;
  }[] = [];
  /** Sinusoidal current injection states (RHS only). */
  private readonly currentSources: { id: string; node: number; iPeakA: number; omega: number; phase: number }[] = [];
  /** Scheduled short-circuit fault element states. */
  private readonly faultStates: FaultElementState[] = [];
  /** Optional Continuous System Model Functions (CSMF) control and protection execution graph. */
  private readonly csmfGraph?: CsmfControlGraph | undefined;
  /** Custom Fortran procedural components. */
  private readonly fortranBlocks: {
    id: string;
    name: string;
    storf: Float64Array;
    stori: Int32Array;
    inputs: { portName: string; sourceId?: string | undefined }[];
    outputs: { portName: string; targetId?: string | undefined }[];
    currentOutputs: Map<string, number>;
    stepFn: (ctx: {
      time: number;
      dt: number;
      firstStep: boolean;
      inputs: (portName: string) => number;
      setOutput: (portName: string, value: number) => void;
      storf: Float64Array;
      stori: Int32Array;
    }) => void;
  }[] = [];

  /**
   * Constructs an `EmtSolver` instance from a circuit topology definition and solver options,
   * automatically promoting the study to 3-phase mode if unbalanced faults, vector-group
   * transformers, single-pole breakers, zero-sequence RLC branches, or modal FD lines are present.
   *
   * @param circuit Complete EMT network topology and apparatus definition.
   * @param options Time step, duration, frequency, damping, and nonlinear iteration options.
   */
  constructor(circuit: EmtCircuitDefinition, options: EmtSolverOptions) {
    const hasUnbalancedFaults =
      circuit.faults?.some((f) => f.faultType !== undefined && f.faultType !== "3LG" && f.faultType !== "ABC") ?? false;
    const hasVectorGroupXfmr =
      circuit.transformers?.some((x) => x.windingConnection !== undefined && x.windingConnection !== "Yg-Yg") ?? false;
    const hasSinglePoleBreaker =
      circuit.breakers?.some((b) => b.singlePoleTripPhase !== undefined && b.singlePoleTripPhase !== "ALL") ?? false;
    const hasZeroSeqRlc = (circuit.rlc ?? []).some(
      (b) => b.r0 !== undefined || b.l0 !== undefined || b.c0 !== undefined,
    );
    const hasModalFdLines = (circuit.modalFdLines?.length ?? 0) > 0;

    this.isThreePhase = Boolean(
      options.threePhase ||
      hasUnbalancedFaults ||
      hasVectorGroupXfmr ||
      hasSinglePoleBreaker ||
      hasZeroSeqRlc ||
      hasModalFdLines,
    );
    this.nPhases = this.isThreePhase ? 3 : 1;

    this.options = {
      timeStepSec: options.timeStepSec,
      durationSec: options.durationSec,
      nominalFrequencyHz: options.nominalFrequencyHz ?? 60.0,
      enableCda: options.enableCda ?? true,
      enableInterpolation: options.enableInterpolation ?? true,
      steadyStateInit: options.steadyStateInit ?? false,
      threePhase: this.isThreePhase,
      maxNonlinearIterations: Math.max(1, Math.round(options.maxNonlinearIterations ?? 1)),
      nonlinearToleranceVolts: Math.max(1e-6, options.nonlinearToleranceVolts ?? 1.0),
      backend: options.backend ?? "auto",
    };

    const dt = this.options.timeStepSec;
    if (circuit.csmfBlocks && circuit.csmfBlocks.length > 0) {
      this.csmfGraph = new CsmfControlGraph(circuit.csmfBlocks, dt, this.options.nominalFrequencyHz);
    }
    if (circuit.customFortranBlocks && circuit.customFortranBlocks.length > 0) {
      for (const b of circuit.customFortranBlocks) {
        this.fortranBlocks.push({
          id: b.id,
          name: b.name ?? b.id,
          storf: new Float64Array(Math.max(b.numRealStates ?? 1, 1)),
          stori: new Int32Array(Math.max(b.numIntStates ?? 1, 1)),
          inputs: b.inputs ?? [],
          outputs: b.outputs ?? [],
          currentOutputs: new Map<string, number>(),
          stepFn: b.step,
        });
      }
    }

    // 1. Index buses (GND is -1). In 3-phase mode, bus i occupies nodes [3*i + 0, 3*i + 1, 3*i + 2].
    this.busNames = [...circuit.buses];
    this.nBuses = this.busNames.length;
    this.nNodes = this.nBuses * this.nPhases;
    for (let i = 0; i < this.nBuses; i++) {
      this.busMap.set(this.busNames[i]!, i);
    }

    const getBusIdx = (name: string): number => {
      if (name === "0" || name.toUpperCase() === "GND" || name.toUpperCase() === "GROUND") return -1;
      return this.busMap.get(name) ?? -1;
    };

    const getNodePhase = (name: string, phaseIdx: number): number => {
      const bIdx = getBusIdx(name);
      return bIdx >= 0 ? bIdx * this.nPhases + phaseIdx : -1;
    };

    // 2. Initialize RLC branches (per phase, plus optional mutual zero-sequence coupling)
    for (const b of circuit.rlc ?? []) {
      const l = b.l ?? 0;
      const c = b.c ?? 0;
      const r = b.r ?? (l === 0 && c === 0 ? 0.001 : 0);

      const isSeries = c > 0 && (l > 0 || r > 0);
      const hasZeroSeq = this.isThreePhase && (b.r0 !== undefined || b.l0 !== undefined || b.c0 !== undefined);
      const l0 = b.l0 ?? l;
      const c0 = b.c0 ?? c;
      const r0 = b.r0 ?? r;

      if (isSeries) {
        const zEq1 = r + (2 * l) / dt + dt / (2 * c);
        const gTotal1 = zEq1 > 1e-18 ? 1 / zEq1 : 1e6;
        const zEq0 = c0 > 0 ? r0 + (2 * l0) / dt + dt / (2 * c0) : l0 > 0 ? r0 + (2 * l0) / dt : r0 > 0 ? r0 : 1e-4;
        const gTotal0 = zEq0 > 1e-18 ? 1 / zEq0 : 1e6;
        const gTotal = hasZeroSeq ? (2 * gTotal1 + gTotal0) / 3 : gTotal1;
        const gMutual = hasZeroSeq ? (gTotal0 - gTotal1) / 3 : 0;

        for (let p = 0; p < this.nPhases; p++) {
          const entry: SeriesRlcBranchState = {
            id: p === 0 ? b.id : `${b.id}_ph${p}`,
            fromNode: getNodePhase(b.from, p),
            toNode: getNodePhase(b.to, p),
            r,
            l,
            c,
            gL: gTotal1,
            alphaL: 1,
            gC: 0,
            gTotal,
            iHistL: 0,
            iHistC: 0,
            current: 0,
            hasZeroSeq,
            r0,
            l0,
            c0,
            gL0: gTotal0,
            alphaL0: 1,
            gC0: 0,
            gMutual,
            iHistL0: 0,
            iHistC0: 0,
            isSeriesRlc: true,
            vCap: 0,
            vCap0: 0,
            iPrev: 0,
            iPrev0: 0,
            gTotal0,
          };
          this.rlcStates.push(entry);
        }
        continue;
      }

      // Exact trapezoidal companion conductance for parallel/single RL or pure C:
      // G_L = dt / (2*L + R*dt), alpha_L = (2*L - R*dt) / (2*L + R*dt)
      const gL = l > 0 ? dt / (2 * l + r * dt) : 0;
      const alphaL = l > 0 ? (2 * l - r * dt) / (2 * l + r * dt) : 1;
      const gC = c > 0 ? (2 * c) / dt : 0;
      const gR = l === 0 ? (r > 0 ? 1 / r : c === 0 ? 1e4 : 0) : 0;
      const gTotal1 = gL + gC + gR;

      const gL0 = l0 > 0 ? dt / (2 * l0 + r0 * dt) : 0;
      const alphaL0 = l0 > 0 ? (2 * l0 - r0 * dt) / (2 * l0 + r0 * dt) : 1;
      const gC0 = c0 > 0 ? (2 * c0) / dt : 0;
      const gR0 = l0 === 0 ? (r0 > 0 ? 1 / r0 : c0 === 0 ? 1e4 : 0) : 0;
      const gTotal0 = gL0 + gC0 + gR0;

      const gTotal = hasZeroSeq ? (2 * gTotal1 + gTotal0) / 3 : gTotal1;
      const gMutual = hasZeroSeq ? (gTotal0 - gTotal1) / 3 : 0;

      for (let p = 0; p < this.nPhases; p++) {
        this.rlcStates.push({
          id: p === 0 ? b.id : `${b.id}_ph${p}`,
          fromNode: getNodePhase(b.from, p),
          toNode: getNodePhase(b.to, p),
          r,
          l,
          c,
          gL,
          alphaL,
          gC,
          gTotal,
          iHistL: 0,
          iHistC: 0,
          current: 0,
          hasZeroSeq,
          r0,
          l0,
          c0,
          gL0,
          alphaL0,
          gC0,
          gMutual,
          iHistL0: 0,
          iHistC0: 0,
        });
      }
    }

    // 2b. Initialize two-winding transformers with true turns ratio and 3-phase vector groups
    if (circuit.transformers) {
      for (const xfmr of circuit.transformers) {
        const v1Kv = Math.max(1e-3, xfmr.primaryKv);
        const v2Kv = Math.max(1e-3, xfmr.secondaryKv);
        const vBase = v1Kv * 1e3;
        const sBase = Math.max(1e-3, xfmr.mvaRating) * 1e6;
        const zBase = (vBase * vBase) / sBase;
        const xPu = xfmr.leakageReactancePu > 0 ? xfmr.leakageReactancePu : 0.08;
        const l = (xPu * zBase) / (2 * Math.PI * this.options.nominalFrequencyHz);
        const r = 0.005 * zBase;
        const gLeakage = dt / (2 * l + r * dt);
        const alphaL = (2 * l - r * dt) / (2 * l + r * dt);

        const fromBus = xfmr.fromBus ?? xfmr.primaryBus ?? "0";
        const toBus = xfmr.toBus ?? xfmr.secondaryBus ?? "0";
        const aNom = v1Kv / v2Kv;
        const vecGroup = xfmr.windingConnection ?? "Yg-Yg";

        if (!this.isThreePhase) {
          this.xfmrWindings.push({
            id: xfmr.id,
            phaseIndex: 0,
            pPosNode: getNodePhase(fromBus, 0),
            pNegNode: -1,
            sPosNode: getNodePhase(toBus, 0),
            sNegNode: -1,
            turnsRatio: aNom,
            gLeakage,
            alphaL,
            iHistPrimary: 0,
            currentPrimary: 0,
            currentSecondary: 0,
          });
        } else {
          for (let p = 0; p < 3; p++) {
            const pNext = (p + 1) % 3;
            let pPosNode = getNodePhase(fromBus, p);
            let pNegNode = -1;
            let sPosNode = getNodePhase(toBus, p);
            let sNegNode = -1;
            let aEff = aNom;

            if (vecGroup === "Yg-D") {
              // Wye-grounded primary (V_LN = V1/sqrt(3)), Delta secondary (V_LL = V2)
              sNegNode = getNodePhase(toBus, pNext);
              aEff = aNom / Math.SQRT2 / (Math.sqrt(3) / Math.SQRT2); // aNom / sqrt(3)
            } else if (vecGroup === "D-Yg") {
              // Delta primary (V_LL = V1), Wye-grounded secondary (V_LN = V2/sqrt(3))
              pNegNode = getNodePhase(fromBus, pNext);
              aEff = aNom * Math.sqrt(3);
            } else if (vecGroup === "D-D") {
              pNegNode = getNodePhase(fromBus, pNext);
              sNegNode = getNodePhase(toBus, pNext);
              aEff = aNom;
            }

            this.xfmrWindings.push({
              id: p === 0 ? xfmr.id : `${xfmr.id}_ph${p}`,
              phaseIndex: p,
              pPosNode,
              pNegNode,
              sPosNode,
              sNegNode,
              turnsRatio: aEff,
              gLeakage,
              alphaL,
              iHistPrimary: 0,
              currentPrimary: 0,
              currentSecondary: 0,
            });
          }
        }
      }
    }

    // 2c. Initialize Circuit Breakers with Current Zero-Crossing Arc Extinction
    if (circuit.breakers) {
      for (const brk of circuit.breakers) {
        const closedInit = brk.closedInitially ?? true;
        const rClosed = brk.rClosedOhm !== undefined && brk.rClosedOhm > 0 ? brk.rClosedOhm : 1e-3;
        const rOpen = brk.rOpenOhm !== undefined && brk.rOpenOhm > 0 ? brk.rOpenOhm : 1e9;
        const gClosed = 1 / rClosed;
        const gOpen = 1 / rOpen;
        const tripPhase = brk.singlePoleTripPhase ?? "ALL";

        for (let p = 0; p < this.nPhases; p++) {
          const phaseLabel = p === 0 ? "A" : p === 1 ? "B" : "C";
          const canTripThisPole = tripPhase === "ALL" || tripPhase === phaseLabel;
          this.breakerPoles.push({
            id: p === 0 ? brk.id : `${brk.id}_ph${p}`,
            phaseIndex: p,
            fromNode: getNodePhase(brk.from, p),
            toNode: getNodePhase(brk.to, p),
            gClosed,
            gOpen,
            gCurrent: closedInit ? gClosed : gOpen,
            isClosed: closedInit,
            pendingOpen: false,
            openTimeSec: canTripThisPole && brk.openTimeSec !== undefined ? brk.openTimeSec : Infinity,
            closeTimeSec: brk.closeTimeSec ?? Infinity,
            choppingCurrentAmp: brk.choppingCurrentAmp ?? 0.5,
            current: 0,
            diode: brk.diode === true,
          });
        }
      }
    }

    // 3. Initialize Bergeron transmission lines (with fractional delay interpolation)
    if (circuit.transmissionLines) {
      for (const line of circuit.transmissionLines) {
        const len = line.lengthKm;
        const l_km = line.lPerKm ?? 0.001;
        const c_km = line.cPerKm ?? 1.2e-8;
        const r_km = line.rPerKm ?? 0.03;

        const totalL = l_km * len;
        const totalC = c_km * len;
        const zc = Math.sqrt(totalL / totalC); // Characteristic surge impedance
        const tau = len * Math.sqrt(l_km * c_km); // Propagation delay
        const exactSteps = Math.max(1, tau / dt);
        const delaySteps = Math.max(1, Math.floor(exactSteps));
        const delayFraction = exactSteps - delaySteps;

        for (let p = 0; p < this.nPhases; p++) {
          this.lineStates.push({
            id: p === 0 ? line.id : `${line.id}_ph${p}`,
            fromNode: getNodePhase(line.from, p),
            toNode: getNodePhase(line.to, p),
            lengthKm: len,
            rTotal: r_km * len,
            zc,
            tauSec: tau,
            delaySteps,
            delayFraction,
            bufferFrom: new Float64Array(delaySteps + 2),
            bufferTo: new Float64Array(delaySteps + 2),
            bufferIdx: 0,
            gc: 1 / zc,
          });
        }
      }
    }

    // 3b. Initialize Frequency-Dependent Lines (FDPM), Modal 3-Phase FD Lines, Saturable Transformers, MOV Surge Arresters, and 6th-Order Synchronous Machines
    if (circuit.fdLines) {
      for (const fdCfg of circuit.fdLines) {
        this.fdLineStates.push(createFdLineState(fdCfg, dt));
      }
    }
    if (circuit.modalFdLines) {
      for (const mfdCfg of circuit.modalFdLines) {
        const fromNodes = [
          getNodePhase(mfdCfg.fromBus, 0),
          getNodePhase(mfdCfg.fromBus, 1),
          getNodePhase(mfdCfg.fromBus, 2),
        ];
        const toNodes = [getNodePhase(mfdCfg.toBus, 0), getNodePhase(mfdCfg.toBus, 1), getNodePhase(mfdCfg.toBus, 2)];
        this.modalFdLineStates.push(createModalFdLineState(mfdCfg, fromNodes, toNodes, dt));
      }
    }
    if (circuit.saturableTransformers) {
      for (const satCfg of circuit.saturableTransformers) {
        if (satCfg.primaryBus !== undefined && satCfg.secondaryBus !== undefined) {
          for (let p = 0; p < this.nPhases; p++) {
            this.satXfmrStates.push(
              createSaturableTransformerState(
                {
                  ...satCfg,
                  id: p === 0 ? satCfg.id : `${satCfg.id}_ph${p}`,
                  primaryNode: getNodePhase(satCfg.primaryBus, p),
                  secondaryNode: getNodePhase(satCfg.secondaryBus, p),
                },
                dt,
              ),
            );
          }
        } else {
          this.satXfmrStates.push(createSaturableTransformerState(satCfg, dt));
        }
      }
    }
    if (circuit.surgeArresters) {
      for (const movCfg of circuit.surgeArresters) {
        for (let p = 0; p < this.nPhases; p++) {
          this.arresterStates.push(
            createSurgeArresterState(
              { ...movCfg, id: p === 0 ? movCfg.id : `${movCfg.id}_ph${p}` },
              getNodePhase(movCfg.bus, p),
              p,
            ),
          );
        }
      }
    }
    if (circuit.synchronousMachines) {
      for (const smCfg of circuit.synchronousMachines) {
        const smNodes: number[] = [];
        for (let p = 0; p < this.nPhases; p++) {
          smNodes.push(getNodePhase(smCfg.bus, p));
        }
        this.syncMachineStates.push(createSynchronousMachineState(smCfg, smNodes, this.options.nominalFrequencyHz));
      }
    }
    if (circuit.inductionMachines) {
      for (const imCfg of circuit.inductionMachines) {
        const imNodes: number[] = [];
        for (let p = 0; p < this.nPhases; p++) {
          imNodes.push(getNodePhase(imCfg.bus, p));
        }
        this.indMachineStates.push(createInductionMachineState(imCfg, imNodes, this.options.nominalFrequencyHz));
      }
    }
    if (circuit.converterBridges) {
      for (const convCfg of circuit.converterBridges) {
        const convNodes: number[] = [];
        for (let p = 0; p < this.nPhases; p++) {
          convNodes.push(getNodePhase(convCfg.bus, p));
        }
        this.converterStates.push(createConverterBridgeState(convCfg, convNodes, dt, this.options.nominalFrequencyHz));
      }
    }

    // 4. Initialize Black-Box FMU IBR instances
    if (circuit.fmuInstances) {
      for (const fmu of circuit.fmuInstances) {
        const vBase = fmu.ratedKv * 1e3;
        const sBase = fmu.ratedMva * 1e6;
        const gEq = sBase / (vBase * vBase);

        for (let p = 0; p < this.nPhases; p++) {
          const phaseShift = (p * 2 * Math.PI) / 3;
          this.fmuStates.push({
            id: p === 0 ? fmu.id : `${fmu.id}_ph${p}`,
            node: getNodePhase(fmu.bus, p),
            ratedMva: fmu.ratedMva,
            ratedKv: fmu.ratedKv,
            gEq,
            iInjected: 0,
            pSetpointMw: fmu.pSetpointMw ?? fmu.ratedMva * 0.9,
            qSetpointMvar: fmu.qSetpointMvar ?? 0,
            pllAngle: -phaseShift,
            iReal: 1.0,
            iImag: 0,
          });
        }
      }
    }

    // 5. Initialize AC Sources (3-phase balanced 0, -120°, +120° when threePhase is active)
    if (circuit.sources) {
      for (let i = 0; i < circuit.sources.length; i++) {
        const s = circuit.sources[i]!;
        const baseId = s.id ?? `Source_${i + 1}`;
        const basePhase = s.phaseRad ?? 0;
        const gSource = s.gSource ?? (s.rSource && s.rSource > 0 ? 1.0 / s.rSource : 1e3);
        for (let p = 0; p < this.nPhases; p++) {
          const phaseOffset = p === 0 ? 0 : p === 1 ? -(2 * Math.PI) / 3 : (2 * Math.PI) / 3;
          this.sources.push({
            id: p === 0 ? baseId : `${baseId}_ph${p}`,
            node: getNodePhase(s.bus, p),
            vPeakKv: s.vPeakKv,
            omega: s.dc ? 0 : 2 * Math.PI * s.freqHz,
            phase: s.dc ? Math.PI / 2 : basePhase + phaseOffset,
            gSource,
          });
        }
      }
    }

    // 5b. Initialize sinusoidal current sources (balanced across phases like voltage sources)
    if (circuit.currentSources) {
      for (let i = 0; i < circuit.currentSources.length; i++) {
        const s = circuit.currentSources[i]!;
        const baseId = s.id ?? `CurrentSource_${i + 1}`;
        for (let p = 0; p < this.nPhases; p++) {
          const node = getNodePhase(s.bus, p);
          if (node < 0) continue;
          const phaseOffset = p === 0 ? 0 : p === 1 ? -(2 * Math.PI) / 3 : (2 * Math.PI) / 3;
          this.currentSources.push({
            id: p === 0 ? baseId : `${baseId}_ph${p}`,
            node,
            iPeakA: s.iPeakA ?? 0,
            omega: 2 * Math.PI * (s.freqHz ?? 0),
            phase: (s.phaseRad ?? 0) + phaseOffset,
          });
        }
      }
    }

    // 6. Initialize Time-Switched Balanced & Unbalanced Faults
    if (circuit.faults) {
      for (let i = 0; i < circuit.faults.length; i++) {
        const f = circuit.faults[i]!;
        const rFault = f.faultResistanceOhm !== undefined && f.faultResistanceOhm > 0 ? f.faultResistanceOhm : 1e-3;
        const gFault = 1 / rFault;
        const fType: FaultKind = f.faultType ?? "3LG";
        const baseId = f.id ?? `Fault_${i + 1}`;
        const startSec = f.startSec;
        const endSec = f.startSec + f.durationSec;

        if (!this.isThreePhase) {
          this.faultStates.push({
            id: baseId,
            nodeA: getNodePhase(f.bus, 0),
            nodeB: -1,
            startSec,
            endSec,
            gFault,
            isActive: false,
          });
        } else {
          const nA = getNodePhase(f.bus, 0);
          const nB = getNodePhase(f.bus, 1);
          const nC = getNodePhase(f.bus, 2);

          if (fType === "SLG" || fType === "AG") {
            this.faultStates.push({ id: baseId, nodeA: nA, nodeB: -1, startSec, endSec, gFault, isActive: false });
          } else if (fType === "BG") {
            this.faultStates.push({ id: baseId, nodeA: nB, nodeB: -1, startSec, endSec, gFault, isActive: false });
          } else if (fType === "CG") {
            this.faultStates.push({ id: baseId, nodeA: nC, nodeB: -1, startSec, endSec, gFault, isActive: false });
          } else if (fType === "LL" || fType === "AB") {
            this.faultStates.push({ id: baseId, nodeA: nA, nodeB: nB, startSec, endSec, gFault, isActive: false });
          } else if (fType === "BC") {
            this.faultStates.push({ id: baseId, nodeA: nB, nodeB: nC, startSec, endSec, gFault, isActive: false });
          } else if (fType === "CA") {
            this.faultStates.push({ id: baseId, nodeA: nC, nodeB: nA, startSec, endSec, gFault, isActive: false });
          } else if (fType === "LLG" || fType === "ABG") {
            this.faultStates.push({
              id: `${baseId}_A`,
              nodeA: nA,
              nodeB: -1,
              startSec,
              endSec,
              gFault,
              isActive: false,
            });
            this.faultStates.push({
              id: `${baseId}_B`,
              nodeA: nB,
              nodeB: -1,
              startSec,
              endSec,
              gFault,
              isActive: false,
            });
          } else if (fType === "BCG") {
            this.faultStates.push({
              id: `${baseId}_B`,
              nodeA: nB,
              nodeB: -1,
              startSec,
              endSec,
              gFault,
              isActive: false,
            });
            this.faultStates.push({
              id: `${baseId}_C`,
              nodeA: nC,
              nodeB: -1,
              startSec,
              endSec,
              gFault,
              isActive: false,
            });
          } else if (fType === "CAG") {
            this.faultStates.push({
              id: `${baseId}_C`,
              nodeA: nC,
              nodeB: -1,
              startSec,
              endSec,
              gFault,
              isActive: false,
            });
            this.faultStates.push({
              id: `${baseId}_A`,
              nodeA: nA,
              nodeB: -1,
              startSec,
              endSec,
              gFault,
              isActive: false,
            });
          } else {
            // 3LG / ABC
            this.faultStates.push({
              id: `${baseId}_A`,
              nodeA: nA,
              nodeB: -1,
              startSec,
              endSec,
              gFault,
              isActive: false,
            });
            this.faultStates.push({
              id: `${baseId}_B`,
              nodeA: nB,
              nodeB: -1,
              startSec,
              endSec,
              gFault,
              isActive: false,
            });
            this.faultStates.push({
              id: `${baseId}_C`,
              nodeA: nC,
              nodeB: -1,
              startSec,
              endSec,
              gFault,
              isActive: false,
            });
          }
        }
      }
    }
  }

  /** Returns the internal runtime states of all Metal-Oxide Varistor (MOV) surge arresters in the network. */
  public getSurgeArresterStates(): readonly SurgeArresterState[] {
    return this.arresterStates;
  }

  /** Returns the internal runtime states of all 6th-order synchronous machines (Park dq0 + swing/exciter/governor). */
  public getSynchronousMachineStates(): readonly SynchronousMachineState[] {
    return this.syncMachineStates;
  }

  /** Returns the internal runtime states of all 4th-order dq induction machine loads/generators. */
  public getInductionMachineStates(): readonly InductionMachineState[] {
    return this.indMachineStates;
  }

  /** Returns the internal runtime states of all power-electronic converter bridges (VSC / LCC). */
  public getConverterBridgeStates(): readonly ConverterBridgeState[] {
    return this.converterStates;
  }

  /**
   * Runs the full electromagnetic transient (EMT) simulation over `[0, durationSec]`.
   *
   * Stamps and factorizes the nodal companion conductance matrix (with automatic BBDF
   * traveling-wave subsystem decoupling), optionally initializes from AC phasor steady state,
   * steps through discrete fault/breaker events with Critical Damping Adjustment (CDA) and
   * linear zero-crossing interpolation, performs within-step Newton-Raphson compensation for
   * saturable cores and MOV arresters, and computes sliding-window symmetrical components.
   */
  public solve(): EmtSimulationResult {
    const startTime = Date.now();
    const dt = this.options.timeStepSec;
    const totalSteps = Math.ceil(this.options.durationSec / dt);

    // 1. Instantiate native WASM EMT solver & configure global options
    const maxBranches = Math.max(64, this.rlcStates.length + 16);
    const maxSources = Math.max(32, this.sources.length + this.currentSources.length + 8);
    const bridge = new WasmEmtBridge(this.nNodes, dt, maxBranches, maxSources);
    bridge.setSolverOptions(this.options.enableCda, this.options.enableInterpolation);
    bridge.setNonlinearIterationOptions(this.options.maxNonlinearIterations, this.options.nonlinearToleranceVolts);

    // 2. Register RLC branches (preserving 3-phase zero-sequence mutual coupling)
    for (let i = 0; i < this.rlcStates.length; i++) {
      const b = this.rlcStates[i]!;
      if (b.hasZeroSeq && this.isThreePhase && i % 3 === 0 && i + 2 < this.rlcStates.length) {
        const b1 = this.rlcStates[i + 1]!;
        const b2 = this.rlcStates[i + 2]!;
        bridge.addThreePhaseZeroSeqBranch(
          b.fromNode,
          b.toNode,
          b1.fromNode,
          b1.toNode,
          b2.fromNode,
          b2.toNode,
          b.r,
          b.l,
          b.c,
          b.r0 ?? b.r,
          b.l0 ?? b.l,
          b.c0 ?? b.c,
        );
        i += 2;
      } else {
        bridge.addBranch(b.fromNode, b.toNode, b.r, b.l, b.c);
      }
    }

    // 2b. Register coupled transformer windings, saturable transformers, and breakers
    for (const w of this.xfmrWindings) {
      bridge.addTransformerWinding(w.pPosNode, w.pNegNode, w.sPosNode, w.sNegNode, w.gLeakage, w.alphaL, w.turnsRatio);
    }
    for (const sat of this.satXfmrStates) {
      bridge.addTransformerWinding(
        sat.config.primaryNode,
        -1,
        sat.config.secondaryNode,
        -1,
        sat.gLeakage,
        1.0,
        sat.ratio,
      );
      bridge.addSaturableCore(
        sat.config.primaryNode,
        sat.config.lUnsatH,
        sat.config.lSatH,
        sat.config.kneeFluxWb,
        sat.config.remanentFluxWb ?? 0,
      );
    }
    for (const bp of this.breakerPoles) {
      bridge.addBreaker(bp.fromNode, bp.toNode, {
        rClosedOhm: 1.0 / bp.gClosed,
        rOpenOhm: 1.0 / bp.gOpen,
        closedInitially: bp.isClosed,
        openTimeSec: Number.isFinite(bp.openTimeSec) ? bp.openTimeSec : 1e9,
        closeTimeSec: Number.isFinite(bp.closeTimeSec) ? bp.closeTimeSec : 1e9,
        choppingCurrentAmp: bp.choppingCurrentAmp,
        diode: bp.diode === true,
      });
    }

    // 2c. Register traveling-wave Bergeron, FD, and 3-phase modal FD lines
    for (const line of this.lineStates) {
      bridge.addBergeronLine(line.fromNode, line.toNode, line.zc, line.tauSec, line.rTotal);
    }
    for (const fd of this.fdLineStates) {
      bridge.addFrequencyDependentLine({
        fromNode: fd.config.fromNode,
        toNode: fd.config.toNode,
        gInf: fd.config.y0,
        tauSec: fd.config.tauSec,
        yPoles: fd.config.yPoles,
        hPoles: fd.config.hPoles,
      });
    }
    for (const mfd of this.modalFdLineStates) {
      const m0Idx = bridge.addFrequencyDependentLine({
        fromNode: -1,
        toNode: -1,
        gInf: mfd.mode0.config.y0,
        tauSec: mfd.mode0.config.tauSec,
        yPoles: mfd.mode0.config.yPoles,
        hPoles: mfd.mode0.config.hPoles,
      });
      const maIdx = bridge.addFrequencyDependentLine({
        fromNode: -1,
        toNode: -1,
        gInf: mfd.modeAlpha.config.y0,
        tauSec: mfd.modeAlpha.config.tauSec,
        yPoles: mfd.modeAlpha.config.yPoles,
        hPoles: mfd.modeAlpha.config.hPoles,
      });
      const mbIdx = bridge.addFrequencyDependentLine({
        fromNode: -1,
        toNode: -1,
        gInf: mfd.modeBeta.config.y0,
        tauSec: mfd.modeBeta.config.tauSec,
        yPoles: mfd.modeBeta.config.yPoles,
        hPoles: mfd.modeBeta.config.hPoles,
      });
      bridge.addModalFdLine(
        mfd.fromNodes[0] ?? -1,
        mfd.fromNodes[1] ?? -1,
        mfd.fromNodes[2] ?? -1,
        mfd.toNodes[0] ?? -1,
        mfd.toNodes[1] ?? -1,
        mfd.toNodes[2] ?? -1,
        m0Idx,
        maIdx,
        mbIdx,
      );
    }

    // 2d. Register MOV surge arresters, rotating machines, converter bridges, faults, and sources
    for (const mov of this.arresterStates) {
      const arrIdx = bridge.addSurgeArrester(mov.node, -1, mov.vRefVolts);
      bridge.setArresterPowerLaw(arrIdx, mov.iRefAmp, mov.alphaLeakage, mov.alphaClamping, mov.alphaUpturn);
    }
    for (const sm of this.syncMachineStates) {
      const cfg = sm.config;
      bridge.addSynchronousMachine({
        nodeA: sm.nodes[0] ?? -1,
        nodeB: sm.nodes[1] ?? -1,
        nodeC: sm.nodes[2] ?? -1,
        sBaseMva: cfg.ratedMva * 1.5,
        vBaseKvLL: cfg.ratedKv * Math.sqrt(1.5),
        freqHz: cfg.nominalFreqHz ?? this.options.nominalFrequencyHz,
        xd: cfg.xdPu,
        xq: cfg.xqPu,
        xdPrime: cfg.xdPrimePu,
        xqPrime: cfg.xqPrimePu,
        xdSub: cfg.xdDoublePrimePu,
        td0Prime: cfg.td0PrimeSec,
        tq0Prime: cfg.tq0PrimeSec,
        td0Sub: cfg.td0DoublePrimeSec,
        tq0Sub: cfg.tq0DoublePrimeSec,
        hInertia: cfg.inertiaConstantH,
        dampingD: cfg.dampingD,
        pmPu: cfg.mechanicalPowerPu,
        efPu: cfg.fieldVoltagePu,
      });
    }
    for (const im of this.indMachineStates) {
      const cfg = im.config;
      const indIdx = bridge.addInductionMachine({
        nodeA: im.nodes[0] ?? -1,
        nodeB: im.nodes[1] ?? -1,
        nodeC: im.nodes[2] ?? -1,
        sBaseMva: cfg.ratedMva,
        vBaseKvLL: cfg.ratedKv,
        freqHz: cfg.nominalFreqHz ?? this.options.nominalFrequencyHz,
        rsPu: cfg.rsPu,
        xsPu: cfg.xsPu,
        xmPu: cfg.xmPu,
        rrPu: cfg.rrPu,
        xrPu: cfg.xrPu,
        hInertia: cfg.inertiaConstantH,
        dampingD: cfg.dampingD,
        tmLoadPu: cfg.mechanicalTorquePu,
        isDfig: cfg.machineType === "dfig",
        crowbarThresholdPu: cfg.crowbarTriggerCurrentPu,
      });
      bridge.setInductionMachineParams(
        indIdx,
        im.slip,
        cfg.vRotorDPu ?? 0.0,
        cfg.vRotorQPu ?? 0.0,
        cfg.crowbarResistancePu ?? 0.15,
        im.vBasePeak,
        im.gSubOhmInv,
      );
    }
    for (const conv of this.converterStates) {
      const cfg = conv.config;
      const topo = cfg.topology ?? cfg.kind ?? "vsc_pwm";
      const mode: "vsc_pwm" | "lcc_6pulse" | "mmc_thevenin" =
        topo === "lcc_6pulse"
          ? "lcc_6pulse"
          : topo === "mmc_thevenin" || topo === "mmc_valve_gpu"
            ? "mmc_thevenin"
            : "vsc_pwm";
      const phaseAngleRad =
        cfg.phaseAngleRad ?? (cfg.phaseAngleDeg !== undefined ? (cfg.phaseAngleDeg * Math.PI) / 180.0 : undefined);
      bridge.addConverterBridge({
        nodeA: conv.nodes[0] ?? -1,
        nodeB: conv.nodes[1] ?? -1,
        nodeC: conv.nodes[2] ?? -1,
        mode,
        vBaseKvLL: cfg.ratedAcKv ?? cfg.ratedKv ?? 230.0,
        vdcKv: cfg.nominalDcKv ?? cfg.dcLinkKv ?? 400.0,
        freqHz: cfg.nominalFreqHz ?? this.options.nominalFrequencyHz,
        carrierFreqHz: cfg.carrierFreqHz,
        phaseAngleRad,
        firingAngleDeg: cfg.firingAngleDeg,
        modulationIndex: cfg.modulationIndex,
        nSubmodulesPerArm: cfg.numSubmodulesPerArm,
        cSubmoduleFarad: cfg.submoduleCapacitanceF,
        lArmHenry: cfg.armInductanceH,
        rArmOhm: cfg.armResistanceOhm,
        lFilterH: cfg.filterInductanceH ?? cfg.commutationInductanceH ?? 0.005,
        rFilterOhm: cfg.filterResistanceOhm ?? 0.05,
        dcCapacitanceF: cfg.dcCapacitanceF,
        dcLoadConductanceS: cfg.dcLoadConductanceS,
        dcCurrentSourceAmp: cfg.dcCurrentSourceAmp,
        enableCcsc: cfg.enableCcsc,
      });
    }
    for (const f of this.faultStates) {
      bridge.addFault(f.nodeA, f.nodeB, f.startSec, f.endSec, 1.0 / f.gFault);
    }
    for (const src of this.sources) {
      const isDc = src.omega === 0 && Math.abs(src.phase - Math.PI / 2) < 1e-9;
      bridge.addSource({
        node: src.node,
        vPeakKv: src.vPeakKv,
        freqHz: src.omega / (2 * Math.PI),
        phaseRad: isDc ? 0 : src.phase,
        gSource: src.gSource,
        isDc,
      });
    }
    for (const cs of this.currentSources) {
      bridge.addSource({
        node: cs.node,
        vPeakKv: cs.iPeakA,
        freqHz: cs.omega / (2 * Math.PI),
        phaseRad: cs.phase,
        gSource: 0,
        isDc: cs.omega === 0 && Math.abs(cs.phase - Math.PI / 2) < 1e-9,
        isCurrent: true,
      });
    }

    // 2e. Register external Norton ports for Black-Box FMU IBR instances
    const fmuPortIndices: number[] = [];
    for (const fmu of this.fmuStates) {
      fmuPortIndices.push(bridge.addExternalNortonPort(fmu.node, fmu.gEq));
    }

    // 2f. Determine whether CSMF control graph can execute fully natively in WASM
    const csmfNative = this.fmuStates.length === 0 && this.fortranBlocks.length === 0 && this.canRunCsmfInWasm();
    const nCtrlNative = csmfNative && this.csmfGraph ? this.csmfGraph.blocks.length : 0;
    if (csmfNative && this.csmfGraph) {
      this.registerCsmfInWasm(bridge);
    }

    // 3. Stamp & LU-factorize [G], allocate WASM recording buffers, and seed steady-state initialization
    bridge.buildAndFactorize();
    bridge.allocateTrajectory(totalSteps);
    if (csmfNative) {
      bridge.allocateBranchTrajectory(totalSteps);
      if (nCtrlNative > 0) {
        bridge.allocateCtrlTrajectory(totalSteps, nCtrlNative);
      }
    }

    if (this.options.steadyStateInit) {
      const vMinusDt = initializePhasorSteadyState(
        this.nNodes,
        2 * Math.PI * this.options.nominalFrequencyHz,
        dt,
        this.rlcStates,
        this.xfmrWindings,
        this.breakerPoles,
        this.lineStates,
        this.satXfmrStates,
        this.fmuStates,
        this.sources,
      );
      for (let i = 0; i < this.nNodes; i++) {
        bridge.setNodeVoltage(i, vMinusDt[i]!);
      }
      for (let i = 0; i < this.rlcStates.length; i++) {
        const b = this.rlcStates[i]!;
        if (isSeriesRlcBranch(b)) {
          bridge.setBranchState(
            i,
            b.iHistL,
            b.iHistC,
            b.current,
            b.vCap,
            b.iPrev,
            b.iHistL0 ?? 0,
            b.iHistC0 ?? 0,
            b.vCap0,
            b.iPrev0,
          );
        } else {
          bridge.setBranchState(i, b.iHistL, b.iHistC, b.current, 0, 0, b.iHistL0 ?? 0, b.iHistC0 ?? 0, 0, 0);
        }
      }
      for (let i = 0; i < this.xfmrWindings.length; i++) {
        const w = this.xfmrWindings[i]!;
        bridge.setXfmrState(i, w.iHistPrimary, w.currentPrimary);
      }
      for (let i = 0; i < this.breakerPoles.length; i++) {
        bridge.setBreakerCurrent(i, this.breakerPoles[i]!.current);
      }
      for (let i = 0; i < this.lineStates.length; i++) {
        const line = this.lineStates[i]!;
        for (let k = 0; k < line.bufferFrom.length; k++) {
          bridge.setBergeronSample(i, k, line.bufferFrom[k]!, line.bufferTo[k]!);
        }
        bridge.setBergeronIdx(i, line.bufferIdx);
      }
      for (let i = 0; i < this.satXfmrStates.length; i++) {
        const sat = this.satXfmrStates[i]!;
        bridge.setSatCoreState(i, sat.fluxWb, sat.vPrimaryPrev);
      }
    }

    // 4. Allocate output maps
    const busVoltages = new Map<string, Float64Array>();
    const busPhaseVoltages = this.isThreePhase ? new Map<string, ThreePhaseWaveform>() : undefined;
    for (const busName of this.busNames) {
      const phA = new Float64Array(totalSteps);
      busVoltages.set(busName, phA);
      if (busPhaseVoltages) {
        busPhaseVoltages.set(busName, {
          a: phA,
          b: new Float64Array(totalSteps),
          c: new Float64Array(totalSteps),
        });
      }
    }

    const branchCurrents = new Map<string, Float64Array>();
    const branchPhaseCurrents = this.isThreePhase ? new Map<string, ThreePhaseWaveform>() : undefined;
    const registerBranchOutput = (baseId: string, phaseIndex: number) => {
      if (phaseIndex === 0) {
        const phA = new Float64Array(totalSteps);
        branchCurrents.set(baseId, phA);
        if (branchPhaseCurrents) {
          branchPhaseCurrents.set(baseId, {
            a: phA,
            b: new Float64Array(totalSteps),
            c: new Float64Array(totalSteps),
          });
        }
      }
    };

    for (let i = 0; i < this.rlcStates.length; i++) {
      registerBranchOutput(this.rlcStates[i]!.id, i % this.nPhases);
    }
    for (const w of this.xfmrWindings) {
      registerBranchOutput(w.id, w.phaseIndex);
    }
    for (const bp of this.breakerPoles) {
      registerBranchOutput(bp.id, bp.phaseIndex);
    }
    for (const mov of this.arresterStates) {
      registerBranchOutput(mov.id, mov.phaseIndex);
    }
    for (const sm of this.syncMachineStates) {
      registerBranchOutput(sm.config.id, 0);
    }
    for (const im of this.indMachineStates) {
      registerBranchOutput(im.config.id, 0);
    }
    for (const conv of this.converterStates) {
      registerBranchOutput(conv.config.id, 0);
    }
    for (const mfd of this.modalFdLineStates) {
      registerBranchOutput(mfd.config.id, 0);
    }
    for (let i = 0; i < this.fmuStates.length; i++) {
      registerBranchOutput(this.fmuStates[i]!.id, i % this.nPhases);
    }

    const controlSignals =
      this.csmfGraph || this.fortranBlocks.length > 0 ? new Map<string, Float64Array>() : undefined;
    if (this.csmfGraph && controlSignals) {
      for (const blockId of this.csmfGraph.getBlockIds()) {
        controlSignals.set(blockId, new Float64Array(totalSteps));
      }
    }
    if (controlSignals && this.fortranBlocks.length > 0) {
      for (const fb of this.fortranBlocks) {
        if (!controlSignals.has(fb.id)) {
          controlSignals.set(fb.id, new Float64Array(totalSteps));
        }
        for (const out of fb.outputs) {
          const sigId = out.targetId ?? `${fb.id}_${out.portName}`;
          if (!controlSignals.has(sigId)) {
            controlSignals.set(sigId, new Float64Array(totalSteps));
          }
        }
      }
    }

    let timePoints: Float64Array;
    const useTightWasmLoop = csmfNative && this.fmuStates.length === 0 && this.fortranBlocks.length === 0;

    if (useTightWasmLoop) {
      // 5A. Tight in-WASM execution path
      const wasmRes = bridge.solve(totalSteps, {
        recordBranchCurrents: true,
        nCtrlBlocks: nCtrlNative,
        skipAllocate: true,
      });
      timePoints = wasmRes.timePoints;

      for (let b = 0; b < this.nBuses; b++) {
        const name = this.busNames[b]!;
        if (!this.isThreePhase) {
          busVoltages.get(name)!.set(wasmRes.voltages[b]!);
        } else {
          const wf = busPhaseVoltages!.get(name)!;
          wf.a.set(wasmRes.voltages[b * 3]!);
          wf.b.set(wasmRes.voltages[b * 3 + 1]!);
          wf.c.set(wasmRes.voltages[b * 3 + 2]!);
        }
      }

      const bTraj = wasmRes.branchTrajectories;
      if (bTraj) {
        let ch = 0;
        for (let i = 0; i < this.rlcStates.length; i++) {
          const phaseIdx = i % this.nPhases;
          const baseBranch = this.rlcStates[i - phaseIdx]!;
          const src = bTraj[ch++]!;
          if (phaseIdx === 0) branchCurrents.get(baseBranch.id)!.set(src);
          else if (branchPhaseCurrents) {
            const wf = branchPhaseCurrents.get(baseBranch.id)!;
            if (phaseIdx === 1) wf.b.set(src);
            else wf.c.set(src);
          }
        }
        for (let i = 0; i < this.xfmrWindings.length; i++) {
          const w = this.xfmrWindings[i]!;
          const baseWinding = this.xfmrWindings[i - w.phaseIndex]!;
          const src = bTraj[ch++]!;
          if (w.phaseIndex === 0) branchCurrents.get(baseWinding.id)!.set(src);
          else if (branchPhaseCurrents) {
            const wf = branchPhaseCurrents.get(baseWinding.id)!;
            if (w.phaseIndex === 1) wf.b.set(src);
            else wf.c.set(src);
          }
        }
        ch += this.satXfmrStates.length; // skip saturable transformer internal leakage windings
        for (let i = 0; i < this.breakerPoles.length; i++) {
          const bp = this.breakerPoles[i]!;
          const basePole = this.breakerPoles[i - bp.phaseIndex]!;
          const src = bTraj[ch++]!;
          if (bp.phaseIndex === 0) branchCurrents.get(basePole.id)!.set(src);
          else if (branchPhaseCurrents) {
            const wf = branchPhaseCurrents.get(basePole.id)!;
            if (bp.phaseIndex === 1) wf.b.set(src);
            else wf.c.set(src);
          }
        }
        for (let i = 0; i < this.arresterStates.length; i++) {
          const mov = this.arresterStates[i]!;
          const baseMov = this.arresterStates[i - mov.phaseIndex]!;
          const src = bTraj[ch++]!;
          if (mov.phaseIndex === 0) branchCurrents.get(baseMov.id)!.set(src);
          else if (branchPhaseCurrents) {
            const wf = branchPhaseCurrents.get(baseMov.id)!;
            if (mov.phaseIndex === 1) wf.b.set(src);
            else wf.c.set(src);
          }
        }
        for (const sm of this.syncMachineStates) {
          branchCurrents.get(sm.config.id)!.set(bTraj[ch]!);
          if (branchPhaseCurrents && sm.nodes.length === 3) {
            const wf = branchPhaseCurrents.get(sm.config.id)!;
            wf.b.set(bTraj[ch + 1]!);
            wf.c.set(bTraj[ch + 2]!);
          }
          ch += 3;
        }
        for (const im of this.indMachineStates) {
          branchCurrents.get(im.config.id)!.set(bTraj[ch]!);
          if (branchPhaseCurrents && im.nodes.length === 3) {
            const wf = branchPhaseCurrents.get(im.config.id)!;
            wf.b.set(bTraj[ch + 1]!);
            wf.c.set(bTraj[ch + 2]!);
          }
          ch += 3;
        }
        for (const conv of this.converterStates) {
          branchCurrents.get(conv.config.id)!.set(bTraj[ch]!);
          if (branchPhaseCurrents && conv.nodes.length === 3) {
            const wf = branchPhaseCurrents.get(conv.config.id)!;
            wf.b.set(bTraj[ch + 1]!);
            wf.c.set(bTraj[ch + 2]!);
          }
          ch += 3;
        }
        for (const mfd of this.modalFdLineStates) {
          branchCurrents.get(mfd.config.id)!.set(bTraj[ch]!);
          if (branchPhaseCurrents) {
            const wf = branchPhaseCurrents.get(mfd.config.id)!;
            wf.b.set(bTraj[ch + 1]!);
            wf.c.set(bTraj[ch + 2]!);
          }
          ch += 3;
        }
      }

      if (wasmRes.ctrlTrajectories && this.csmfGraph && controlSignals) {
        const blocks = this.csmfGraph.blocks;
        for (let bi = 0; bi < blocks.length; bi++) {
          const arr = controlSignals.get(blocks[bi]!.config.id);
          if (arr && wasmRes.ctrlTrajectories[bi]) {
            arr.set(wasmRes.ctrlTrajectories[bi]!);
          }
        }
      }
    } else {
      // 5B. Co-simulation step-by-step WASM path (customFortranBlocks, FMU IBRs, or extended CSMF)
      timePoints = new Float64Array(totalSteps);

      for (let step = 0; step < totalSteps; step++) {
        const t = step * dt;
        timePoints[step] = t;

        for (let i = 0; i < this.fmuStates.length; i++) {
          bridge.setExternalNortonCurrent(fmuPortIndices[i]!, this.fmuStates[i]!.iInjected);
        }

        bridge.step();
        const vVec = bridge.getVoltages();

        // Record bus voltages & WASM element currents for this step
        for (let b = 0; b < this.nBuses; b++) {
          const name = this.busNames[b]!;
          if (!this.isThreePhase) {
            busVoltages.get(name)![step] = vVec[b]!;
          } else {
            const wf = busPhaseVoltages!.get(name)!;
            wf.a[step] = vVec[b * 3]!;
            wf.b[step] = vVec[b * 3 + 1]!;
            wf.c[step] = vVec[b * 3 + 2]!;
          }
        }
        for (let i = 0; i < this.rlcStates.length; i++) {
          const phaseIdx = i % this.nPhases;
          const baseBranch = this.rlcStates[i - phaseIdx]!;
          const cur = bridge.getBranchCurrent(i);
          if (phaseIdx === 0) branchCurrents.get(baseBranch.id)![step] = cur;
          else if (branchPhaseCurrents) {
            const wf = branchPhaseCurrents.get(baseBranch.id)!;
            if (phaseIdx === 1) wf.b[step] = cur;
            else wf.c[step] = cur;
          }
        }
        for (let i = 0; i < this.xfmrWindings.length; i++) {
          const w = this.xfmrWindings[i]!;
          const baseWinding = this.xfmrWindings[i - w.phaseIndex]!;
          const cur = bridge.getXfmrCurrent(i);
          if (w.phaseIndex === 0) branchCurrents.get(baseWinding.id)![step] = cur;
          else if (branchPhaseCurrents) {
            const wf = branchPhaseCurrents.get(baseWinding.id)!;
            if (w.phaseIndex === 1) wf.b[step] = cur;
            else wf.c[step] = cur;
          }
        }
        for (let i = 0; i < this.breakerPoles.length; i++) {
          const bp = this.breakerPoles[i]!;
          const basePole = this.breakerPoles[i - bp.phaseIndex]!;
          const cur = bridge.getBreakerCurrent(i);
          if (bp.phaseIndex === 0) branchCurrents.get(basePole.id)![step] = cur;
          else if (branchPhaseCurrents) {
            const wf = branchPhaseCurrents.get(basePole.id)!;
            if (bp.phaseIndex === 1) wf.b[step] = cur;
            else wf.c[step] = cur;
          }
        }
        for (let i = 0; i < this.arresterStates.length; i++) {
          const mov = this.arresterStates[i]!;
          const baseMov = this.arresterStates[i - mov.phaseIndex]!;
          const cur = bridge.getArresterCurrent(i);
          if (mov.phaseIndex === 0) branchCurrents.get(baseMov.id)![step] = cur;
          else if (branchPhaseCurrents) {
            const wf = branchPhaseCurrents.get(baseMov.id)!;
            if (mov.phaseIndex === 1) wf.b[step] = cur;
            else wf.c[step] = cur;
          }
        }
        for (let i = 0; i < this.syncMachineStates.length; i++) {
          const sm = this.syncMachineStates[i]!;
          branchCurrents.get(sm.config.id)![step] = bridge.getMachineTerminalCurrent(i, 0);
          if (branchPhaseCurrents && sm.nodes.length === 3) {
            const wf = branchPhaseCurrents.get(sm.config.id)!;
            wf.b[step] = bridge.getMachineTerminalCurrent(i, 1);
            wf.c[step] = bridge.getMachineTerminalCurrent(i, 2);
          }
        }
        for (let i = 0; i < this.indMachineStates.length; i++) {
          const im = this.indMachineStates[i]!;
          branchCurrents.get(im.config.id)![step] = bridge.getInductionMachineTerminalCurrent(i, 0);
          if (branchPhaseCurrents && im.nodes.length === 3) {
            const wf = branchPhaseCurrents.get(im.config.id)!;
            wf.b[step] = bridge.getInductionMachineTerminalCurrent(i, 1);
            wf.c[step] = bridge.getInductionMachineTerminalCurrent(i, 2);
          }
        }
        for (let i = 0; i < this.converterStates.length; i++) {
          const conv = this.converterStates[i]!;
          branchCurrents.get(conv.config.id)![step] = bridge.getConverterTerminalCurrent(i, 0);
          if (branchPhaseCurrents && conv.nodes.length === 3) {
            const wf = branchPhaseCurrents.get(conv.config.id)!;
            wf.b[step] = bridge.getConverterTerminalCurrent(i, 1);
            wf.c[step] = bridge.getConverterTerminalCurrent(i, 2);
          }
        }
        for (let i = 0; i < this.modalFdLineStates.length; i++) {
          const mfd = this.modalFdLineStates[i]!;
          branchCurrents.get(mfd.config.id)![step] = bridge.getModalFdLineCurrent(i, 0);
          if (branchPhaseCurrents) {
            const wf = branchPhaseCurrents.get(mfd.config.id)!;
            wf.b[step] = bridge.getModalFdLineCurrent(i, 1);
            wf.c[step] = bridge.getModalFdLineCurrent(i, 2);
          }
        }

        // Advance Black-Box FMU IBR controllers (closed-loop PLL & IEEE 2800 LVRT current injection)
        for (let i = 0; i < this.fmuStates.length; i++) {
          const fmu = this.fmuStates[i]!;
          if (fmu.node >= 0) {
            const vPoi = vVec[fmu.node]!;
            const vNomPeak = Math.max(1.0, fmu.ratedKv * 1e3);
            const vNorm = vPoi / vNomPeak;

            const phaseError = vNorm * Math.cos(fmu.pllAngle);
            const kpPll = 20.0;
            fmu.pllAngle += (2 * Math.PI * this.options.nominalFrequencyHz + kpPll * phaseError) * dt;
            if (fmu.pllAngle > 2 * Math.PI) fmu.pllAngle -= 2 * Math.PI;
            if (fmu.pllAngle < 0) fmu.pllAngle += 2 * Math.PI;

            const vPeakEstPu = Math.min(2.0, Math.abs(vNorm) * Math.SQRT2);
            fmu.iReal = 0.98 * fmu.iReal + 0.02 * vPeakEstPu;

            const iRatedPeak = (fmu.ratedMva * 1e6) / (vNomPeak * Math.sqrt(2));
            const iActivePeak = (fmu.pSetpointMw * 1e6) / (vNomPeak * Math.sqrt(2));
            const iReactiveBase = (fmu.qSetpointMvar * 1e6) / (vNomPeak * Math.sqrt(2));
            const vSag = Math.max(0, 0.9 - fmu.iReal);
            const iReactiveLvrt =
              vSag > 0 ? Math.min(iRatedPeak, iReactiveBase + 2.0 * vSag * iRatedPeak) : iReactiveBase;
            fmu.iImag = iReactiveLvrt;

            const iTarget = iActivePeak * Math.sin(fmu.pllAngle) - iReactiveLvrt * Math.cos(fmu.pllAngle);
            fmu.iInjected = iTarget;

            const phaseIdx = i % this.nPhases;
            const baseFmu = this.fmuStates[i - phaseIdx]!;
            if (phaseIdx === 0) branchCurrents.get(baseFmu.id)![step] = iTarget;
            else if (branchPhaseCurrents) {
              const wf = branchPhaseCurrents.get(baseFmu.id)!;
              if (phaseIdx === 1) wf.b[step] = iTarget;
              else wf.c[step] = iTarget;
            }
          }
        }

        // Evaluate Custom Fortran blocks & drive WASM actuators
        for (const fb of this.fortranBlocks) {
          const inputLookup = (portName: string): number => {
            const inp = fb.inputs.find(
              (inpItem) => inpItem.portName === portName || inpItem.portName.toLowerCase() === portName.toLowerCase(),
            );
            if (!inp || !inp.sourceId) return 0;
            const srcId = inp.sourceId;

            const bIdx = this.busMap.get(srcId);
            if (bIdx !== undefined) return vVec[bIdx * this.nPhases] ?? 0;

            const branchCur = branchCurrents.get(srcId);
            if (branchCur) return branchCur[step] ?? 0;

            if (this.csmfGraph && this.csmfGraph.blockMap.has(srcId)) {
              return this.csmfGraph.getOutput(srcId);
            }

            for (const otherFb of this.fortranBlocks) {
              if (otherFb.currentOutputs.has(srcId)) {
                return otherFb.currentOutputs.get(srcId) ?? 0;
              }
              for (const out of otherFb.outputs) {
                if (out.targetId === srcId || `${otherFb.id}_${out.portName}` === srcId) {
                  return otherFb.currentOutputs.get(out.portName) ?? 0;
                }
              }
            }
            return 0;
          };

          const setOutput = (portName: string, val: number): void => {
            fb.currentOutputs.set(portName, val);
            const out = fb.outputs.find(
              (o) => o.portName === portName || o.portName.toLowerCase() === portName.toLowerCase(),
            );
            const sigId = out?.targetId ?? `${fb.id}_${portName}`;
            if (controlSignals) {
              const arr = controlSignals.get(sigId);
              if (arr) arr[step] = val;
              const mainArr = controlSignals.get(fb.id);
              if (mainArr) mainArr[step] = val;
            }
          };

          fb.stepFn({
            time: t,
            dt,
            firstStep: step === 0,
            inputs: inputLookup,
            setOutput,
            storf: fb.storf,
            stori: fb.stori,
          });

          for (const out of fb.outputs) {
            if (!out.targetId) continue;
            const val = fb.currentOutputs.get(out.portName) ?? 0;
            for (let bi = 0; bi < this.breakerPoles.length; bi++) {
              const bp = this.breakerPoles[bi]!;
              if (bp.id === out.targetId || bp.id.startsWith(`${out.targetId}_ph`)) {
                bridge.setBreakerCommand(bi, val > 0.5 ? 2 : 3);
              }
            }
            for (let si = 0; si < this.sources.length; si++) {
              const src = this.sources[si]!;
              if (src.id === out.targetId || src.id.startsWith(`${out.targetId}_ph`)) {
                bridge.setSourceVPeakKv(si, val);
              }
            }
          }
        }

        // Evaluate CSMF graph & drive WASM / FMU actuators
        const getFortranSignal = (sigId: string): number | undefined => {
          for (const fb of this.fortranBlocks) {
            if (fb.id === sigId) {
              const firstPort = fb.outputs[0]?.portName;
              if (firstPort && fb.currentOutputs.has(firstPort)) {
                return fb.currentOutputs.get(firstPort);
              }
            }
            if (fb.currentOutputs.has(sigId)) {
              return fb.currentOutputs.get(sigId);
            }
            for (const out of fb.outputs) {
              if (out.targetId === sigId || `${fb.id}_${out.portName}` === sigId) {
                return fb.currentOutputs.get(out.portName);
              }
            }
          }
          return undefined;
        };

        if (this.csmfGraph && controlSignals) {
          this.csmfGraph.step(
            (busName, phaseIdx = 0) => {
              const bIdx = this.busMap.get(busName);
              if (bIdx === undefined) return 0;
              const nodeIdx = bIdx * this.nPhases + Math.min(phaseIdx, this.nPhases - 1);
              return vVec[nodeIdx] ?? 0;
            },
            (branchId, phaseIdx = 0) => {
              if (!this.isThreePhase || phaseIdx === 0) {
                const arr = branchCurrents.get(branchId);
                return arr ? (arr[step] ?? 0) : 0;
              }
              const wf = branchPhaseCurrents?.get(branchId);
              if (!wf) return 0;
              return phaseIdx === 1 ? (wf.b[step] ?? 0) : (wf.c[step] ?? 0);
            },
            getFortranSignal,
          );

          for (const blockId of this.csmfGraph.getBlockIds()) {
            const arr = controlSignals.get(blockId);
            if (arr) arr[step] = this.csmfGraph.getOutput(blockId);
          }

          for (const act of this.csmfGraph.getActuators()) {
            if (act.type === "breaker_trip" && act.value > 0.5) {
              for (let bi = 0; bi < this.breakerPoles.length; bi++) {
                const bp = this.breakerPoles[bi]!;
                if (bp.id === act.targetId || bp.id.startsWith(`${act.targetId}_ph`)) {
                  bridge.setBreakerCommand(bi, 1);
                }
              }
            } else if (act.type === "breaker_status") {
              for (let bi = 0; bi < this.breakerPoles.length; bi++) {
                const bp = this.breakerPoles[bi]!;
                if (bp.id === act.targetId || bp.id.startsWith(`${act.targetId}_ph`)) {
                  bridge.setBreakerCommand(bi, act.value > 0.5 ? 2 : 3);
                }
              }
            } else if (act.type === "fmu_p_mw") {
              for (const fmu of this.fmuStates) {
                if (fmu.id === act.targetId || fmu.id.startsWith(`${act.targetId}_ph`)) {
                  fmu.pSetpointMw = act.value;
                }
              }
            } else if (act.type === "fmu_q_mvar") {
              for (const fmu of this.fmuStates) {
                if (fmu.id === act.targetId || fmu.id.startsWith(`${act.targetId}_ph`)) {
                  fmu.qSetpointMvar = act.value;
                }
              }
            } else if (act.type === "source_v_kv") {
              for (let si = 0; si < this.sources.length; si++) {
                const src = this.sources[si]!;
                if (src.id === act.targetId || src.id.startsWith(`${act.targetId}_ph`)) {
                  bridge.setSourceVPeakKv(si, act.value);
                }
              }
            }
          }
        }
      }
    }

    // 6. Synchronize scalar/terminal element states back from WASM
    this.syncElementStatesFromWasm(bridge);

    // 7. Compute Symmetrical Components (V0, V1, V2) via 1-cycle sliding fundamental DFT when in 3-phase mode
    let sequenceVoltages: Map<string, SequenceWaveform> | undefined;
    if (this.isThreePhase && busPhaseVoltages) {
      sequenceVoltages = this.computeSequenceVoltages(busPhaseVoltages, totalSteps, dt);
    }

    const wallClockTimeMs = Date.now() - startTime;

    return {
      time: timePoints,
      busVoltages,
      busPhaseVoltages,
      sequenceVoltages,
      branchCurrents,
      branchPhaseCurrents,
      controlSignals,
      metrics: {
        totalSteps,
        wallClockTimeMs,
        factorizationCount: bridge.getFactorizationCount(),
        subsystemCount: this.computeSubsystemCount(),
        totalNonlinearIterations: bridge.getTotalNonlinearIterations(),
        backend: "wasm",
      },
    };
  }

  private computeSubsystemCount(): number {
    if (this.nNodes <= 0) return 0;
    const parent = new Int32Array(this.nNodes);
    for (let i = 0; i < this.nNodes; i++) parent[i] = i;

    const find = (x: number): number => {
      let root = x;
      while (parent[root] !== root) root = parent[root]!;
      let cur = x;
      while (cur !== root) {
        const nxt = parent[cur]!;
        parent[cur] = root;
        cur = nxt;
      }
      return root;
    };
    const unite = (a: number, b: number) => {
      if (a < 0 || b < 0 || a >= this.nNodes || b >= this.nNodes) return;
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };
    const uniteGroup = (nodes: number[]) => {
      let anchor = -1;
      for (const n of nodes) {
        if (n >= 0 && n < this.nNodes) {
          if (anchor < 0) anchor = n;
          else unite(anchor, n);
        }
      }
    };

    for (let i = 0; i < this.rlcStates.length; i++) {
      const b = this.rlcStates[i]!;
      unite(b.fromNode, b.toNode);
      if (b.hasZeroSeq && this.isThreePhase && i % 3 === 0 && i + 2 < this.rlcStates.length) {
        const b1 = this.rlcStates[i + 1]!;
        const b2 = this.rlcStates[i + 2]!;
        uniteGroup([b.fromNode, b.toNode, b1.fromNode, b1.toNode, b2.fromNode, b2.toNode]);
      }
    }
    for (const w of this.xfmrWindings) {
      uniteGroup([w.pPosNode, w.pNegNode, w.sPosNode, w.sNegNode]);
    }
    for (const bp of this.breakerPoles) {
      unite(bp.fromNode, bp.toNode);
    }
    for (const f of this.faultStates) {
      unite(f.nodeA, f.nodeB);
    }
    for (const sat of this.satXfmrStates) {
      unite(sat.config.primaryNode, sat.config.secondaryNode);
    }
    for (const mfd of this.modalFdLineStates) {
      uniteGroup(mfd.fromNodes);
      uniteGroup(mfd.toNodes);
    }

    const roots = new Set<number>();
    for (let i = 0; i < this.nNodes; i++) {
      roots.add(find(i));
    }
    return roots.size;
  }

  private resolveCsmfCurrentSensor(target: string, phaseIdx: number): { kind: 0 | 1 | 2; idx: number } | undefined {
    const targetId = phaseIdx === 0 || !this.isThreePhase ? target : `${target}_ph${phaseIdx}`;
    for (let i = 0; i < this.rlcStates.length; i++) {
      if (this.rlcStates[i]!.id === targetId) return { kind: 0, idx: i };
    }
    for (let i = 0; i < this.breakerPoles.length; i++) {
      if (this.breakerPoles[i]!.id === targetId) return { kind: 1, idx: i };
    }
    for (let i = 0; i < this.xfmrWindings.length; i++) {
      if (this.xfmrWindings[i]!.id === targetId) return { kind: 2, idx: i };
    }
    return undefined;
  }

  private canRunCsmfInWasm(): boolean {
    if (!this.csmfGraph) return true;
    const blocks = this.csmfGraph.blocks;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      const cfg = b.config;
      const p = cfg.params ?? {};

      // Native WASM evaluator processes blocks sequentially in single-pass topological order without cycles
      for (const inIdx of b.inputIndices) {
        if (inIdx < 0 || inIdx >= i) return false;
      }

      switch (cfg.kind) {
        case "const":
        case "gain":
        case "mult":
        case "div":
        case "limit":
        case "pi":
          break;
        case "sum": {
          const count = Math.max(b.inputIndices.length, cfg.inputs?.length ?? 0);
          if (count === 0 || count > 2) return false;
          if (count === 2) {
            const s0 = b.signs[0] ?? 1.0;
            const s1 = b.signs[1] ?? 1.0;
            if (s0 === 0 || s1 === 0) return false;
          }
          break;
        }
        case "lag":
        case "leadlag": {
          const g = Number(cfg.kp ?? p["K"] ?? p["G"] ?? 1.0);
          if (g === 0) return false;
          break;
        }
        case "compar": {
          const highVal = Number(p["high"] ?? 1.0);
          if (highVal === 0) return false;
          break;
        }
        case "tbreakn": {
          const nums = Math.trunc(Number(p["NUMS"] ?? 1));
          if (nums > 2) return false;
          break;
        }
        case "sensor_v":
        case "sensor_i": {
          const scale = cfg.kp ?? (p["K"] !== undefined ? Number(p["K"]) : 1.0);
          if (scale <= 0) return false;
          if (cfg.kind === "sensor_i") {
            const target = String(cfg.sensorTarget ?? p["branch"] ?? "");
            const phaseIdx = Number(p["phase"] ?? 0);
            if (target !== "" && !this.resolveCsmfCurrentSensor(target, phaseIdx)) {
              return false;
            }
          }
          break;
        }
        default:
          return false;
      }

      const act = cfg.actuator;
      if (act) {
        if (act.type === "breaker_trip" || act.type === "breaker_status") {
          let matches = 0;
          for (const bp of this.breakerPoles) {
            if (bp.id === act.targetId || bp.id.startsWith(`${act.targetId}_ph`)) matches++;
          }
          if (matches !== 1) return false;
        } else if (act.type === "source_v_kv") {
          let matches = 0;
          for (const src of this.sources) {
            if (src.id === act.targetId || src.id.startsWith(`${act.targetId}_ph`)) matches++;
          }
          if (matches !== 1) return false;
        } else {
          return false;
        }
      }
    }
    return true;
  }

  private registerCsmfInWasm(bridge: WasmEmtBridge): void {
    if (!this.csmfGraph) return;
    const dt = this.options.timeStepSec;
    const rmsWin = Math.max(2, Math.round(1.0 / (this.options.nominalFrequencyHz * dt)));

    for (const b of this.csmfGraph.blocks) {
      const cfg = b.config;
      const p = cfg.params ?? {};
      const minOut = Number(cfg.minOut ?? p["min"] ?? p["LL"] ?? -1e9);
      const maxOut = Number(cfg.maxOut ?? p["max"] ?? p["UL"] ?? 1e9);
      const clampedMin = Number.isFinite(minOut) ? minOut : -1e9;
      const clampedMax = Number.isFinite(maxOut) ? maxOut : 1e9;
      let wasmIdx = -1;

      switch (cfg.kind) {
        case "const": {
          const val = Number(cfg.value ?? p["value"] ?? p["K"] ?? p["k"] ?? 0);
          wasmIdx = bridge.addControlBlock({ type: "const", p0: val, minOut: clampedMin, maxOut: clampedMax });
          break;
        }
        case "gain": {
          const gainK = Number(cfg.kp ?? cfg.value ?? p["K"] ?? p["k"] ?? p["G"] ?? 1.0);
          wasmIdx = bridge.addControlBlock({
            type: "gain",
            in1: b.inputIndices[0] ?? -1,
            p0: gainK,
            minOut: clampedMin,
            maxOut: clampedMax,
          });
          break;
        }
        case "sum": {
          const count = Math.max(b.inputIndices.length, cfg.inputs?.length ?? 0);
          if (count === 1) {
            wasmIdx = bridge.addControlBlock({
              type: "gain",
              in1: b.inputIndices[0] ?? -1,
              p0: b.signs[0] ?? 1.0,
              minOut: clampedMin,
              maxOut: clampedMax,
            });
          } else {
            const s0 = b.signs[0] ?? 1.0;
            const s1 = b.signs[1] ?? 1.0;
            if (s0 === 1.0 && s1 === -1.0) {
              wasmIdx = bridge.addControlBlock({
                type: "sub",
                in1: b.inputIndices[0] ?? -1,
                in2: b.inputIndices[1] ?? -1,
                minOut: clampedMin,
                maxOut: clampedMax,
              });
            } else {
              wasmIdx = bridge.addControlBlock({
                type: "sum",
                in1: b.inputIndices[0] ?? -1,
                in2: b.inputIndices[1] ?? -1,
                p0: s0,
                p1: s1,
                minOut: clampedMin,
                maxOut: clampedMax,
              });
            }
          }
          break;
        }
        case "mult":
          wasmIdx = bridge.addControlBlock({
            type: "mult",
            in1: b.inputIndices[0] ?? -1,
            in2: b.inputIndices[1] ?? -1,
            minOut: clampedMin,
            maxOut: clampedMax,
          });
          break;
        case "div":
          wasmIdx = bridge.addControlBlock({
            type: "div",
            in1: b.inputIndices[0] ?? -1,
            in2: b.inputIndices[1] ?? -1,
            minOut: clampedMin,
            maxOut: clampedMax,
          });
          break;
        case "limit":
          wasmIdx = bridge.addControlBlock({
            type: "limit",
            in1: b.inputIndices[0] ?? -1,
            minOut: clampedMin,
            maxOut: clampedMax,
          });
          break;
        case "pi": {
          const kp = Number(cfg.kp ?? p["Kp"] ?? p["kp"] ?? p["GP"] ?? 1.0);
          const ti = Number(cfg.tiSec ?? p["Ti"] ?? p["ti"] ?? p["TI"] ?? 0);
          const ki = Number(cfg.ki ?? p["Ki"] ?? p["ki"] ?? (ti > 0 ? 1.0 / ti : 1.0));
          wasmIdx = bridge.addControlBlock({
            type: "pi",
            in1: b.inputIndices[0] ?? -1,
            p0: kp,
            p1: ki,
            minOut: clampedMin,
            maxOut: clampedMax,
          });
          break;
        }
        case "lag": {
          const g = Number(cfg.kp ?? p["K"] ?? p["G"] ?? 1.0);
          const t1 = Math.max(1e-9, Number(cfg.t1Sec ?? p["T"] ?? p["T1"] ?? 0.01));
          wasmIdx = bridge.addControlBlock({
            type: "lag",
            in1: b.inputIndices[0] ?? -1,
            p0: g,
            p1: t1,
            minOut: clampedMin,
            maxOut: clampedMax,
          });
          break;
        }
        case "leadlag": {
          const g = Number(cfg.kp ?? p["K"] ?? p["G"] ?? 1.0);
          const t1 = Math.max(0, Number(cfg.t1Sec ?? p["T1"] ?? 0.01));
          const t2 = Math.max(1e-9, Number(cfg.t2Sec ?? p["T2"] ?? 0.01));
          wasmIdx = bridge.addControlBlock({
            type: "leadlag",
            in1: b.inputIndices[0] ?? -1,
            p0: g,
            p1: t1,
            p2: t2,
            minOut: clampedMin,
            maxOut: clampedMax,
          });
          break;
        }
        case "compar": {
          const highVal = Number(p["high"] ?? 1.0);
          const lowVal = Number(p["low"] ?? 0.0);
          const thresh = Number(cfg.value ?? p["threshold"] ?? p["value"] ?? 0);
          wasmIdx = bridge.addControlBlock({
            type: "compar",
            in1: b.inputIndices[0] ?? -1,
            in2: b.inputIndices[1] ?? -1,
            p0: thresh,
            p1: highVal,
            p2: lowVal,
            minOut: clampedMin,
            maxOut: clampedMax,
          });
          break;
        }
        case "tbreakn": {
          const initClosed = Number(p["INIT"] ?? 1) === 1;
          const nums = Math.trunc(Number(p["NUMS"] ?? 1));
          const p0 = initClosed ? 0.0 : 1.0;
          const p1 = nums >= 1 ? Number(p["TO1"] ?? 0) : -1.0;
          const p2 = nums >= 2 ? Number(p["TO2"] ?? 0) : -1.0;
          wasmIdx = bridge.addControlBlock({
            type: "tbreakn",
            p0,
            p1,
            p2,
            minOut: clampedMin,
            maxOut: clampedMax,
          });
          break;
        }
        case "sensor_v": {
          const target = String(cfg.sensorTarget ?? p["bus"] ?? "");
          const phaseIdx = Number(p["phase"] ?? 0);
          const bIdx = this.busMap.get(target);
          const nodeIdx = bIdx !== undefined ? bIdx * this.nPhases + Math.min(phaseIdx, this.nPhases - 1) : -1;
          const scale = cfg.kp ?? (p["K"] !== undefined ? Number(p["K"]) : 1.0);
          const modeStr = String(p["mode"] ?? (cfg.sensorRms ? "rms" : "instant")).toLowerCase();
          const sensorMode = modeStr === "rms" ? 2 : modeStr === "peak" || modeStr === "abs" ? 1 : 0;
          wasmIdx = bridge.addControlBlock({
            type: "sensor_v",
            in1: nodeIdx,
            p0: scale,
            minOut: clampedMin,
            maxOut: clampedMax,
          });
          bridge.configControlSensor(wasmIdx, 0, sensorMode, sensorMode === 2 ? rmsWin : 0);
          break;
        }
        case "sensor_i": {
          const target = String(cfg.sensorTarget ?? p["branch"] ?? "");
          const phaseIdx = Number(p["phase"] ?? 0);
          const resolved = this.resolveCsmfCurrentSensor(target, phaseIdx);
          const scale = cfg.kp ?? (p["K"] !== undefined ? Number(p["K"]) : 1.0);
          const modeStr = String(p["mode"] ?? (cfg.sensorRms ? "rms" : "instant")).toLowerCase();
          const sensorMode = modeStr === "rms" ? 2 : modeStr === "peak" || modeStr === "abs" ? 1 : 0;
          wasmIdx = bridge.addControlBlock({
            type: "sensor_i",
            in1: resolved ? resolved.idx : -1,
            p0: scale,
            minOut: clampedMin,
            maxOut: clampedMax,
          });
          bridge.configControlSensor(wasmIdx, resolved ? resolved.kind : 0, sensorMode, sensorMode === 2 ? rmsWin : 0);
          break;
        }
      }

      const act = cfg.actuator;
      if (act && wasmIdx >= 0) {
        if (act.type === "breaker_trip" || act.type === "breaker_status") {
          const idx = this.breakerPoles.findIndex(
            (bp) => bp.id === act.targetId || bp.id.startsWith(`${act.targetId}_ph`),
          );
          if (idx >= 0) {
            bridge.bindControlActuator(wasmIdx, act.type === "breaker_trip" ? 1 : 2, idx);
          }
        } else if (act.type === "source_v_kv") {
          const idx = this.sources.findIndex(
            (src) => src.id === act.targetId || src.id.startsWith(`${act.targetId}_ph`),
          );
          if (idx >= 0) {
            bridge.bindControlActuator(wasmIdx, 3, idx);
          }
        }
      }
    }
  }

  private syncElementStatesFromWasm(bridge: WasmEmtBridge): void {
    for (let i = 0; i < this.breakerPoles.length; i++) {
      const bp = this.breakerPoles[i]!;
      bp.isClosed = bridge.getBreakerStatus(i) !== 0;
      bp.current = bridge.getBreakerCurrent(i);
    }
    for (let i = 0; i < this.arresterStates.length; i++) {
      const mov = this.arresterStates[i]!;
      mov.current = bridge.getArresterCurrent(i);
      mov.energyJoules = bridge.getArresterEnergy(i);
    }
    for (let i = 0; i < this.syncMachineStates.length; i++) {
      const sm = this.syncMachineStates[i]!;
      sm.omegaPu = bridge.getMachineSpeedPu(i);
      sm.deltaRad = (bridge.getMachineAngleDeg(i) * Math.PI) / 180.0;
      sm.elecTorquePu = bridge.getMachineTorquePu(i);
      sm.eqPrimePu = bridge.getMachineEqPrimePu(i);
      sm.edPrimePu = bridge.getMachineEdPrimePu(i);
      sm.eqDoublePrimePu = bridge.getMachineEqSubPu(i);
      sm.edDoublePrimePu = bridge.getMachineEdSubPu(i);
      for (let p = 0; p < sm.iTerminalPhase.length; p++) {
        sm.iTerminalPhase[p] = bridge.getMachineTerminalCurrent(i, p);
      }
    }
    for (let i = 0; i < this.indMachineStates.length; i++) {
      const im = this.indMachineStates[i]!;
      im.omegaRotorPu = bridge.getInductionMachineSpeedPu(i);
      im.slip = 1.0 - im.omegaRotorPu;
      im.elecTorquePu = bridge.getInductionMachineTorquePu(i);
      im.crowbarActive = bridge.isInductionMachineCrowbarActive(i);
      im.rotorCurrentMagPu = bridge.getInductionMachineRotorCurrentPu(i);
      im.eqPrimePu = bridge.getInductionMachineEqPrimePu(i);
      im.edPrimePu = bridge.getInductionMachineEdPrimePu(i);
      for (let p = 0; p < im.iTerminalPhase.length; p++) {
        im.iTerminalPhase[p] = bridge.getInductionMachineTerminalCurrent(i, p);
      }
    }
    for (let i = 0; i < this.converterStates.length; i++) {
      const conv = this.converterStates[i]!;
      conv.vDcVolts = bridge.getConverterDcVoltageKv(i) * 1e3;
      conv.iDcAmp = bridge.getConverterIDcAmp(i);
      conv.pAcWatts = bridge.getConverterPAcWatts(i);
      conv.dutyCycleA = bridge.getConverterDutyA(i);
      conv.overlapAngleRad = bridge.getConverterOverlapRad(i);
      conv.activeSubmodulesUpperA = bridge.getConverterActiveSmUpperA(i);
      conv.submoduleVoltageSpreadPct = bridge.getConverterSmSpreadPct(i);
      for (let p = 0; p < conv.iTerminalPhase.length; p++) {
        conv.iTerminalPhase[p] = bridge.getConverterTerminalCurrent(i, p);
      }
    }
  }

  private computeSequenceVoltages(
    busPhaseVoltages: Map<string, ThreePhaseWaveform>,
    totalSteps: number,
    dt: number,
  ): Map<string, SequenceWaveform> {
    const sequenceVoltages = new Map<string, SequenceWaveform>();
    const cycleSteps = Math.max(4, Math.round(1.0 / (this.options.nominalFrequencyHz * dt)));
    const omega = 2 * Math.PI * this.options.nominalFrequencyHz;
    // Fortescue operator a = exp(j * 2*pi/3) = -0.5 + j * sqrt(3)/2, a^2 = -0.5 - j * sqrt(3)/2
    const aRe = -0.5;
    const aIm = 0.5 * Math.sqrt(3);
    const a2Re = -0.5;
    const a2Im = -0.5 * Math.sqrt(3);

    for (const busName of this.busNames) {
      const wf = busPhaseVoltages.get(busName)!;
      const v0 = new Float64Array(totalSteps);
      const v1 = new Float64Array(totalSteps);
      const v2 = new Float64Array(totalSteps);

      let sumAr = 0,
        sumAi = 0;
      let sumBr = 0,
        sumBi = 0;
      let sumCr = 0,
        sumCi = 0;

      const cosBuf = new Float64Array(cycleSteps);
      const sinBuf = new Float64Array(cycleSteps);
      for (let k = 0; k < cycleSteps; k++) {
        cosBuf[k] = Math.cos(omega * k * dt);
        sinBuf[k] = Math.sin(omega * k * dt);
      }

      for (let step = 0; step < totalSteps; step++) {
        const bufIdx = step % cycleSteps;
        const c = Math.cos(omega * step * dt);
        const s = Math.sin(omega * step * dt);

        if (step >= cycleSteps) {
          const oldStep = step - cycleSteps;
          const oldC = Math.cos(omega * oldStep * dt);
          const oldS = Math.sin(omega * oldStep * dt);
          sumAr -= wf.a[oldStep]! * oldC;
          sumAi += wf.a[oldStep]! * oldS;
          sumBr -= wf.b[oldStep]! * oldC;
          sumBi += wf.b[oldStep]! * oldS;
          sumCr -= wf.c[oldStep]! * oldC;
          sumCi += wf.c[oldStep]! * oldS;
        }

        sumAr += wf.a[step]! * c;
        sumAi -= wf.a[step]! * s;
        sumBr += wf.b[step]! * c;
        sumBi -= wf.b[step]! * s;
        sumCr += wf.c[step]! * c;
        sumCi -= wf.c[step]! * s;
        void bufIdx;

        const winCount = Math.min(step + 1, cycleSteps);
        const scale = 2.0 / winCount;
        const VaRe = sumAr * scale,
          VaIm = sumAi * scale;
        const VbRe = sumBr * scale,
          VbIm = sumBi * scale;
        const VcRe = sumCr * scale,
          VcIm = sumCi * scale;

        // V0 = (Va + Vb + Vc) / 3
        const V0Re = (VaRe + VbRe + VcRe) / 3;
        const V0Im = (VaIm + VbIm + VcIm) / 3;

        // a * Vb and a^2 * Vb
        const aVbRe = aRe * VbRe - aIm * VbIm;
        const aVbIm = aRe * VbIm + aIm * VbRe;
        const a2VbRe = a2Re * VbRe - a2Im * VbIm;
        const a2VbIm = a2Re * VbIm + a2Im * VbRe;

        // a * Vc and a^2 * Vc
        const aVcRe = aRe * VcRe - aIm * VcIm;
        const aVcIm = aRe * VcIm + aIm * VcRe;
        const a2VcRe = a2Re * VcRe - a2Im * VcIm;
        const a2VcIm = a2Re * VcIm + a2Im * VcRe;

        // V1 = (Va + a*Vb + a^2*Vc) / 3
        const V1Re = (VaRe + aVbRe + a2VcRe) / 3;
        const V1Im = (VaIm + aVbIm + a2VcIm) / 3;

        // V2 = (Va + a^2*Vb + a*Vc) / 3
        const V2Re = (VaRe + a2VbRe + aVcRe) / 3;
        const V2Im = (VaIm + a2VbIm + aVcIm) / 3;

        v0[step] = Math.hypot(V0Re, V0Im);
        v1[step] = Math.hypot(V1Re, V1Im);
        v2[step] = Math.hypot(V2Re, V2Im);
      }

      sequenceVoltages.set(busName, { v0, v1, v2 });
    }
    return sequenceVoltages;
  }
}
