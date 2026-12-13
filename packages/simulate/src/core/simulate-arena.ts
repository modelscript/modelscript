// SPDX-License-Identifier: AGPL-3.0-or-later

import { DynamicDummyDerivativeSelector } from "@modelscript/formal";
import {
  BinOp,
  Causality,
  collectArenaExprDeps,
  DAEBuilder,
  differentiateArenaExpression,
  eliminateArenaAliases,
  EqKind,
  evaluateArenaExpression,
  ExprKind,
  foldArenaConstants,
  getArenaRuntimeState,
  hasArrayEquations,
  lowerVectorsInterpolateInArena,
  pantelidesIndexReductionArena,
  performBltTransformationArena,
  scalarizeArena,
  Variability,
  VarType,
  WasmEventDetectorBridge,
  type ArenaBltBlock,
  type ArenaExecutionBlock,
} from "@modelscript/runtime";
import { Dual, evaluateArenaDualExpression, evaluateArenaRuntime } from "@modelscript/runtime/wasm_evaluator.js";
import {
  DefaultFmuSubsystem,
  FmuSubsystemRegistry,
  type FmuInstanceMetadata,
  type FmuSubsystem,
} from "@modelscript/runtime/wasm_fmu_subsystem.js";
import { executeArenaStatements, executeArenaStatementsAsync } from "@modelscript/runtime/wasm_statement_executor.js";
import {
  detectPreservedVectorODE,
  runArenaAdaptiveSimulation,
  runArenaCvodeWasm,
  runPreservedVectorODE,
  type ArenaAdaptiveSolverHost,
} from "./arena-adaptive-solver.js";
import {
  ArenaAlgebraicSolver,
  guardSubEpsBooleanRelations,
  type ArenaAlgebraicSolverHost,
} from "./arena-algebraic-solver.js";
import {
  canRunArenaWasmSimulationLoop,
  compileArenaBlocks,
  prepareArenaFlatBytecode,
  runArenaWasmSimulationAndScore,
  runArenaWasmSimulationLoop,
  type ArenaBlockCompilerHost,
  type WasmSimulationAndScoreResult,
} from "./arena-block-compiler.js";
import { ArenaClockedRuntime, type ClockedEventHostCallbacks } from "./arena-clocked-runtime.js";
import {
  ArenaDigitalRuntime,
  executeDigitalAlgorithmSections,
  type DigitalEventHostCallbacks,
} from "./arena-digital-runtime.js";
import {
  checkArenaAssertions,
  checkArenaIntervalSafetyBarriers,
  executeArenaStateMachines,
  extractArenaAssertions,
  extractArenaEventIndicators,
  extractArenaStateMachines,
  extractArenaWhenClauses,
  processArenaWhenClauses,
  type ArenaHybridEventsHost,
} from "./arena-hybrid-events.js";
import {
  allocateDiscreteEventEpoch,
  isAdaptiveArenaSolver,
  type ArenaCpuSolver,
  type ArenaSimulateOptions,
  type ArenaSimulationResult,
  type FlatBytecodeCache,
  type FmuMapping,
  type FrictionStateMapping,
  type SafetyViolationRecord,
  type SimDAEBuilder,
  type VectorStateDescriptor,
} from "./arena-sim-types.js";
import {
  executeArenaSimulation,
  executeArenaSimulationAsync,
  initializeArenaEnvironment,
} from "./arena-simulation-runner.js";
import {
  buildArenaExecutionBlocks,
  expandPreservedArraysAndCallsArena,
  gateGuardedEventIndicatorsArena,
  getStateDummyPriorityScore,
  identifyArenaDerivatives,
  lowerMatchedBranchIfEquationsArena,
  materializeNonParamBindingsArena,
  materializeSynchronousWhenBindingsArena,
  prepareArenaFrictionMappings,
  projectArenaFrictionRestStates,
  promoteInitialIfArrayEqsArena,
  pruneSpuriousZeroFlowConnectEqsArena,
  reduceArenaAffineStateConstraints,
  reduceArenaBilinearVolumeStates,
  reduceArenaSparsePantelides,
  resolveArenaKinematicVelocities,
  resolveArenaOutputs,
  resolveArenaParameters,
} from "./arena-structural-reduction.js";
import { CallbackDispatcher, type IntegratorCallback } from "./callbacks.js";
import type {
  ArenaAssertion,
  ArenaEventIndicator,
  ArenaStateMachineRuntime,
  ArenaWhenClause,
  SimulationDebugger,
} from "./simulation.js";
import type { OnlineSTLMonitor, STLStepResult } from "./stl_monitor.js";

export {
  initializeArenaEnvironment,
  type ArenaSimulateOptions,
  type ArenaSimulationResult,
  type VectorStateDescriptor,
};

interface DummyConstraintGroup {
  eqIdxs: number[];
  candidateVarIdxs: number[];
  jacobianExprIds: number[][] | null;
  resExprIds: number[];
  algOrder: Array<{ nameId: number; exprId: number }>;
  selector: DynamicDummyDerivativeSelector;
  currentDummySet: Set<number>;
}

const cachedPantelidesMeta = new WeakMap<
  DAEBuilder,
  { allStates: Set<number>; stateSelectionMap: Map<number, number> }
>();

const cachedScalarizedArenaMap = new WeakMap<DAEBuilder, { arena: DAEBuilder; overridesKey: string }>();

/**
 * Arena-native DAE/ODE simulation engine operating directly on linear-memory `DAEBuilder` structures.
 *
 * Handles parameter evaluation, Pantelides index reduction, Tarjan BLT causalization,
 * JIT block compilation, hybrid zero-crossing event handling, state machines, and integration
 * via RK4, DOPRI5, BDF, RadauIIA, Symplectic Euler, and SUNDIALS CVODE/IDA WASM.
 */
type SystemExecBlock = Extract<ArenaExecutionBlock, { type: "system" }>;

interface MixedDiscAssign {
  nameId: number;
  defExprId: number;
  isBool: boolean;
  isDriverBool: boolean;
}

interface MixedRepairMeta {
  discAssignments: MixedDiscAssign[];
  contBlock: SystemExecBlock;
  contResIds: Int32Array;
  blockNameIds: Int32Array;
}

export class ArenaSimulator {
  private readonly mixedRepairMetaMap = new WeakMap<SystemExecBlock, MixedRepairMeta | null>();
  /** Resolved parameter and constant values keyed by variable name. */
  public parameters = new Map<string, number>();
  /** Optional interactive debugger hook invoked during equation evaluation and step transitions. */
  public debuggerHook?: SimulationDebugger | undefined;
  /** When true, skips Pantelides index reduction for pre-causalized Index-1 DAEs. */
  public skipPantelides = false;

  /** Recorded safety barrier violations during simulation. */
  public safetyViolations: SafetyViolationRecord[] = [];

  /** Recorded interval / DAE singularity issues. */
  public intervalIssues: string[] = [];

  // Sets of VarIdx for fast arena-native processing
  /** Set of arena variable indices classified as parameters or constants. */
  public parameterVars = new Set<number>();
  /** Set of arena variable indices classified as continuous ODE states ($x$). */
  public stateVars = new Set<number>();
  /** Set of arena variable indices representing state derivatives ($\dot{x}$). */
  public derivativeVars = new Set<number>();
  /** Set of arena variable indices whose derivatives were eliminated by kinematic/affine index reduction. */
  private eliminatedDerVars = new Set<number>();

  /** Topologically sorted equation indices produced by BLT transformation. */
  public sortedEquations: number[] = [];
  /** Strongly connected components (algebraic/causal blocks) produced by Tarjan BLT analysis. */
  public blocks: ArenaBltBlock[] = [];
  /** Set of arena variable indices demoted to algebraic dummy derivatives during Pantelides index reduction. */
  public dummyDerivatives = new Set<number>();
  /** Original continuous ODE states prior to dummy-derivative demotion. */
  public allDifferentialStates = new Set<number>();
  /** Pantelides constraint equation -> initially selected dummy derivative variable mapping. */
  public pantelidesStateSelectionMap = new Map<number, number>();
  /** Dynamic dummy-derivative monitors per constraint level/group. */
  private dummyConstraintGroups: DummyConstraintGroup[] = [];
  /** Baseline row norms for each group's active dummy partition at t=0. */
  private readonly dummyGroupInitRowMax = new WeakMap<DummyConstraintGroup, number[]>();
  /** Known variables (parameters + clocked vars) preserved across dynamic BLT rebuilds. */
  private bltKnownVars: Set<number> = this.parameterVars;
  /** Prepared execution blocks (explicit single assignments and implicit algebraic systems). */
  public executionBlocks: ArenaExecutionBlock[] = [];
  /** Optional JIT-compiled fast-path evaluator for causal execution blocks. */
  public compiledBlocks: ((env: Float64Array) => void) | null = null;
  /** Cached flat bytecode data and WebAssembly memory pointers. */
  public _cachedFlatBytecode: FlatBytecodeCache | null = null;

  /** Extracted when-clauses for event handling. */
  public whenClauses: ArenaWhenClause[] = [];

  /** Extracted assertion equations for runtime checking. */
  public assertions: ArenaAssertion[] = [];

  /** Event indicator functions for zero-crossing detection. */
  public eventIndicators: ArenaEventIndicator[] = [];
  private sampleWhenClauseIndices: number[] = [];
  private sampleEiByClause = new Map<number, number>();
  private sampleLastActiveTime = new Map<number, number>();
  private lastEvalEnv: Float64Array | null = null;
  private timeStringId = -1;
  private preReadyNameId = -1;
  private preBufferReady = false;
  private sampleNextTimeByIdx: Map<number, number> = new Map<number, number>();
  private wasmEventDetector: WasmEventDetectorBridge | null = null;

  /** State machine runtimes. */
  public stateMachineRuntimes: ArenaStateMachineRuntime[] = [];
  /** Synchronous clocked partition runtime (Modelica.Clocked). */
  public clockedRuntime: ArenaClockedRuntime | null = null;
  public digitalRuntime: ArenaDigitalRuntime | null = null;
  private prevStateMachineTime = -1;
  private readonly warnedAssertions = new WeakSet<ArenaAssertion>();

  /**
   * Optional registry of FMU co-simulation subsystems.
   * When set, the simulator delegates input/step/output for matched variable
   * prefixes to the corresponding FmuSubsystem during each integration step.
   */
  public fmuRegistry?: FmuSubsystemRegistry | undefined;
  public fmuLoader?: ((fmuPath: string, instance: FmuInstanceMetadata) => FmuSubsystem) | undefined;

  /** Cached FMU prefix → subsystem mapping (built once in prepare). */
  private fmuMappings: FmuMapping[] = [];
  /** Cached friction/stiction velocity-state mappings (built once in prepare). */
  private frictionStateMappings: FrictionStateMapping[] = [];

  /** Current discrete-event epoch; incremented whenever discrete variables, state machines, or parameters change. */
  private discreteEventEpoch = allocateDiscreteEventEpoch();
  /** True during intermediate trial-stage ODE RHS evaluations inside adaptive solvers. */
  private inAdaptiveTrialStage = false;
  /** Signaled when an algebraic loop diverges badly during an adaptive trial stage so the solver shrinks step size. */
  private algebraicDivergedInTrialStage = false;
  /** Counter of block evaluations (used to cache event indicator environment synchronization). */
  private blockEvalCount = 0;

  /** Flag indicating whether the prepared system is an unconstrained preserved vector ODE. */
  public isVectorMode = false;
  /** Preserved vector state descriptors for direct vector stepping without scalarization. */
  public vectorStates: VectorStateDescriptor[] = [];

  /** Previous-step variable value buffer indexed by interned string ID (for `pre(v)` and edge detection). */
  /** Syncs pre-values into the existing buffer in-place whenever capacity suffices so compiled closures never hold a stale pointer. */
  private syncPreValuesBuffer(src: Float64Array): void {
    if (this.preValuesByStringId && this.preValuesByStringId.length >= src.length) {
      this.preValuesByStringId.fill(0);
      this.preValuesByStringId.set(src);
    } else {
      this.preValuesByStringId = new Float64Array(src);
    }
    getArenaRuntimeState(this.arena).preValuesByStringId = this.preValuesByStringId;
  }

  public preValuesByStringId!: Float64Array;
  private algPreBuffer: Float64Array | null = null;

  /** Zero-allocation algebraic loop solver owning pre-allocated Newton scratch & warm-start buffers. */
  private readonly algebraicSolver: ArenaAlgebraicSolver;

  /** Unified internal host adapter (allocated once per simulator instance) connecting subsystem modules without leaking public API. */
  private readonly internalHost: ArenaAlgebraicSolverHost &
    ArenaBlockCompilerHost &
    ArenaHybridEventsHost &
    ArenaAdaptiveSolverHost;

  /**
   * Creates a new `ArenaSimulator` bound to a flattened `DAEBuilder` arena.
   *
   * @param arena - Flattened DAE arena containing variables, equations, and expressions.
   */
  constructor(public arena: DAEBuilder) {
    this.internalHost = ArenaSimulator.createInternalHost(this);
    this.algebraicSolver = new ArenaAlgebraicSolver(this.internalHost);
  }

  /**
   * Guards against the WASM `dae_isolateEquation` `isTargetVar` bug where `rawId == targetVarId`
   * conflates an interned string ID with a numerically equal variable index.
   */
  private static installIsolateCollisionGuard(arena: DAEBuilder): void {
    const rawArena = arena as unknown as {
      exports?: {
        memory?: WebAssembly.Memory;
        dae_isolateEquation?: ((ptr: number, eqIdx: number, targetVarIdx: number) => number) & {
          __msIsoArena?: DAEBuilder;
          __msOrigIso?: (ptr: number, eqIdx: number, targetVarIdx: number) => number;
        };
        dae_batchIsolate1x1Blocks?: ((
          ptr: number,
          eqPtr: number,
          varPtr: number,
          count: number,
          outPtr: number,
        ) => void) & {
          __msIsoArena?: DAEBuilder;
          __msOrigBatch?: (ptr: number, eqPtr: number, varPtr: number, count: number, outPtr: number) => void;
        };
      };
    };
    const origExports = rawArena.exports;
    const curIso = origExports?.dae_isolateEquation;
    const curBatch = origExports?.dae_batchIsolate1x1Blocks;
    if (!origExports || (typeof curIso !== "function" && typeof curBatch !== "function")) return;
    if (curIso?.__msIsoArena === arena && (!curBatch || curBatch.__msIsoArena === arena)) return;
    const origIso = typeof curIso === "function" ? (curIso.__msOrigIso ?? curIso) : undefined;
    const origBatch = typeof curBatch === "function" ? (curBatch.__msOrigBatch ?? curBatch) : undefined;

    const exprHasRawDataId = (exprId: number, rawId: number, seen = new Set<number>()): boolean => {
      if (exprId < 0 || seen.has(exprId)) return false;
      seen.add(exprId);
      const k = arena.getExprKind(exprId);
      if (k === ExprKind.Name) return arena.getExprData1(exprId) === rawId;
      if (k === ExprKind.Der) {
        const inner = arena.getExprData1(exprId);
        if (inner >= 0 && arena.getExprKind(inner) === ExprKind.Name) {
          return arena.getExprData1(inner) === rawId;
        }
        return exprHasRawDataId(arena.getExprLeft(exprId), rawId, seen);
      }
      if (k === ExprKind.Binary) {
        return (
          exprHasRawDataId(arena.getExprLeft(exprId), rawId, seen) ||
          exprHasRawDataId(arena.getExprRight(exprId), rawId, seen)
        );
      }
      if (k === ExprKind.Unary || k === ExprKind.Negate || k === ExprKind.Pre) {
        const l = arena.getExprLeft(exprId);
        return exprHasRawDataId(l >= 0 ? l : arena.getExprData1(exprId), rawId, seen);
      }
      if (k === ExprKind.IfElse) {
        return (
          exprHasRawDataId(arena.getExprData1(exprId), rawId, seen) ||
          exprHasRawDataId(arena.getExprLeft(exprId), rawId, seen) ||
          exprHasRawDataId(arena.getExprRight(exprId), rawId, seen)
        );
      }
      if (k === ExprKind.Call) {
        const argc = arena.getExprRight(exprId);
        const first = arena.getExprLeft(exprId);
        for (let i = 0; i < argc; i++) {
          const arg = i === 0 ? first : arena.getExprLeft(exprId + i);
          if (arg >= 0 && exprHasRawDataId(arg, rawId, seen)) return true;
        }
      }
      return false;
    };

    const hasCollision = (eqIdx: number, targetVarIdx: number): boolean => {
      if (eqIdx < 0 || targetVarIdx < 0 || targetVarIdx >= arena.varCount) return false;
      const targetNameId = arena.getVarNameId(targetVarIdx);
      return (
        targetVarIdx !== targetNameId &&
        (exprHasRawDataId(arena.getEqLhs(eqIdx), targetVarIdx) || exprHasRawDataId(arena.getEqRhs(eqIdx), targetVarIdx))
      );
    };

    const nextExports: NonNullable<typeof rawArena.exports> = { ...origExports };
    if (origIso) {
      const guardedIso = ((ptr: number, eqIdx: number, targetVarIdx: number): number => {
        if (hasCollision(eqIdx, targetVarIdx)) return 0xffffffff;
        return origIso(ptr, eqIdx, targetVarIdx);
      }) as NonNullable<typeof origExports.dae_isolateEquation>;
      guardedIso.__msIsoArena = arena;
      guardedIso.__msOrigIso = origIso;
      nextExports.dae_isolateEquation = guardedIso;
    }
    if (origBatch) {
      const guardedBatch = ((ptr: number, eqPtr: number, varPtr: number, count: number, outPtr: number): void => {
        origBatch(ptr, eqPtr, varPtr, count, outPtr);
        const mem = nextExports.memory;
        if (mem && count > 0) {
          const eqView = new Int32Array(mem.buffer, eqPtr, count);
          const varView = new Int32Array(mem.buffer, varPtr, count);
          const outView = new Int32Array(mem.buffer, outPtr, count);
          for (let i = 0; i < count; i++) {
            if (outView[i] !== -1 && hasCollision(eqView[i]!, varView[i]!)) {
              outView[i] = -1;
            }
          }
        }
      }) as NonNullable<typeof origExports.dae_batchIsolate1x1Blocks>;
      guardedBatch.__msIsoArena = arena;
      guardedBatch.__msOrigBatch = origBatch;
      nextExports.dae_batchIsolate1x1Blocks = guardedBatch;
    }
    rawArena.exports = nextExports;
  }

  private static createInternalHost(
    sim: ArenaSimulator,
  ): ArenaAlgebraicSolverHost & ArenaBlockCompilerHost & ArenaHybridEventsHost & ArenaAdaptiveSolverHost {
    return {
      get arena() {
        return sim.arena;
      },
      get stateVars() {
        return sim.stateVars;
      },
      get executionBlocks() {
        return sim.executionBlocks;
      },
      get whenClauses() {
        return sim.whenClauses;
      },
      get assertions() {
        return sim.assertions;
      },
      get eventIndicators() {
        return sim.eventIndicators;
      },
      get stateMachineRuntimes() {
        return sim.stateMachineRuntimes;
      },
      get preValuesByStringId() {
        return sim.preValuesByStringId;
      },
      set preValuesByStringId(v) {
        sim.syncPreValuesBuffer(v);
      },
      get preBufferInitialized() {
        return sim.preBufferReady;
      },
      get _cachedFlatBytecode() {
        return sim._cachedFlatBytecode;
      },
      set _cachedFlatBytecode(v) {
        sim._cachedFlatBytecode = v;
      },
      get fmuRegistry() {
        return sim.fmuRegistry;
      },
      get fmuLoader() {
        return sim.fmuLoader;
      },
      get fmuMappings() {
        return sim.fmuMappings;
      },
      get frictionStateMappings() {
        return sim.frictionStateMappings;
      },
      get sampleNextTimeByIdx() {
        return sim.sampleNextTimeByIdx;
      },
      get clockedRuntime() {
        return sim.clockedRuntime;
      },
      get digitalRuntime() {
        return sim.digitalRuntime;
      },
      get safetyViolations() {
        return sim.safetyViolations;
      },
      set safetyViolations(v) {
        sim.safetyViolations = v;
      },
      get intervalIssues() {
        return sim.intervalIssues;
      },
      set intervalIssues(v) {
        sim.intervalIssues = v;
      },
      getDiscreteEventEpoch: () => sim.discreteEventEpoch,
      bumpDiscreteEventEpoch: () => {
        sim.discreteEventEpoch = allocateDiscreteEventEpoch();
      },
      isInAdaptiveTrialStage: () => sim.inAdaptiveTrialStage,
      markAlgebraicDivergedInTrialStage: () => {
        sim.algebraicDivergedInTrialStage = true;
      },
      getBlockEvalCount: () => sim.blockEvalCount,
      getNewtonScratchDualStack: () => sim.algebraicSolver.newtonScratchDualStack,
      solveNewtonBlock: (block, env) => sim.solveSystemBlockWithMixedRepair(block, env),
      evaluateBlocks: (env) => sim.evaluateBlocks(env),
      evaluateDerivativeEquations: (env) => sim.evaluateDerivativeEquations(env),
      executeStateMachines: (env) => sim.executeStateMachines(env),
      stepFmuSubsystemsIfAny: (env, t, dt) => {
        if (sim.fmuMappings.length > 0) sim.stepFmuSubsystems(env, t, dt);
      },
      canRunWasmSimulationLoop: () => sim.canRunWasmSimulationLoop(),
      runWasmSimulationLoop: (steps, step, env, stateIds, derivIds, timeId, opts) =>
        sim.runWasmSimulationLoop(steps, step, env, stateIds, derivIds, timeId, opts),
      buildRhsFunction: (env, stateIds, derivIds, timeId) => sim.buildRhsFunction(env, stateIds, derivIds, timeId),
      processWhenClauses: (env) => sim.processWhenClauses(env),
      checkIntervalSafetyBarriers: (env, stateIds, t) => sim.checkIntervalSafetyBarriers(env, stateIds, t),
    };
  }

  /** Returns the linear-memory WASM EventDetector bridge if available for this arena. */
  public getWasmEventDetector(): WasmEventDetectorBridge | null {
    if (this.wasmEventDetector) return this.wasmEventDetector;
    if (this.arena.ptr === 0) return null;
    try {
      this.wasmEventDetector = new WasmEventDetectorBridge(this.arena.ptr);
      return this.wasmEventDetector;
    } catch {
      return null;
    }
  }

  /**
   * Prepares the DAE arena for numerical integration: scalarizes array equations, resolves parameters,
   * reduces high-index constraints (Pantelides + affine/kinematic reduction), performs Tarjan BLT
   * causalization, compiles execution blocks, and extracts hybrid events, assertions, and state machines.
   */
  prepare() {
    this.discreteEventEpoch = allocateDiscreteEventEpoch();
    this.algebraicSolver.resetWarmStart();
    this.eliminatedDerVars.clear();
    const origArena = this.arena;
    const preOverrides = this.parameters.size > 0 ? new Map(this.parameters) : null;
    const overridesKey = preOverrides
      ? Array.from(preOverrides.entries())
          .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
          .map(([k, v]) => `${k}=${v}`)
          .join("|")
      : "";

    const cachedScalarized = cachedScalarizedArenaMap.get(origArena);
    if (cachedScalarized && cachedScalarized.overridesKey === overridesKey) {
      this.arena = cachedScalarized.arena;
    } else {
      let hasPreservedArrays = hasArrayEquations(this.arena);
      if (!hasPreservedArrays) {
        for (let i = 0; i < this.arena.varCount; i++) {
          if (!this.arena.isVarRemoved(i) && this.arena.getVarShape(i).length > 0) {
            hasPreservedArrays = true;
            break;
          }
        }
      }
      if (hasPreservedArrays) {
        if (detectPreservedVectorODE(this.arena, this.parameters, this.vectorStates, preOverrides)) {
          this.isVectorMode = true;
          return;
        }
        promoteInitialIfArrayEqsArena(this.arena);
        pruneSpuriousZeroFlowConnectEqsArena(this.arena);
        // Repair dropped Vectors.interpolate (`-1` branches in BearingFriction/SupportFriction)
        // before `scalarizeArena` clones invalid `-1` subexpressions into `0`.
        lowerVectorsInterpolateInArena(this.arena, this.parameters);
        this.arena = (scalarizeArena as (arena: DAEBuilder, forceFullScalarize?: boolean) => DAEBuilder)(
          this.arena,
          false,
        );
        expandPreservedArraysAndCallsArena(this.arena);
        materializeNonParamBindingsArena(this.arena);
        lowerMatchedBranchIfEquationsArena(this.arena);
        // Skip WASM dae_foldConstantsEx here: fold.ts resolveNameExprToVarId falls back to
        // data1u < varCount when lookupVariableByName fails (e.g. built-in "time"), which
        // corrupts "time" into an unrelated variable/parameter if its interner ID < varCount.
        // Passing a stub db forces TS-only folding (without needing a full SymbolIndex).
        foldArenaConstants(
          this.arena,
          { query: () => null } as unknown as Parameters<typeof foldArenaConstants>[1],
          undefined,
          false,
          4,
        );
        eliminateArenaAliases(this.arena);
      } else {
        pruneSpuriousZeroFlowConnectEqsArena(this.arena);
        lowerMatchedBranchIfEquationsArena(this.arena);
      }

      ArenaSimulator.installIsolateCollisionGuard(this.arena);
      cachedScalarizedArenaMap.set(origArena, { arena: this.arena, overridesKey });
    }
    const simArena = this.arena as SimDAEBuilder;
    const cachedPrep = simArena._cachedSimPrep;
    const canUseCachedPrep =
      cachedPrep &&
      (!preOverrides || Array.from(preOverrides.entries()).every(([k, v]) => cachedPrep.parameters.get(k) === v));
    if (canUseCachedPrep) {
      this.parameters = new Map(cachedPrep.parameters);
      if (preOverrides) {
        for (const [k, v] of preOverrides) this.parameters.set(k, v);
      }
      this.parameterVars = new Set(cachedPrep.parameterVars);
      for (const i of this.parameterVars) {
        if (this.arena.isVarRemoved(i)) continue;
        const name = this.arena.getVarName(i);
        if (preOverrides && preOverrides.has(name)) {
          this.parameters.set(name, preOverrides.get(name)!);
          continue;
        }
        const exprId = typeof this.arena.getVarExpression === "function" ? this.arena.getVarExpression(i) : undefined;
        let val: number | null = null;
        if (typeof exprId === "number" && exprId !== -1) {
          const rawVal = evaluateArenaExpression(this.arena, exprId, this.parameters);
          if (typeof rawVal === "number" && isFinite(rawVal)) {
            val = rawVal;
          }
        }
        if (val === null || typeof val !== "number" || !isFinite(val)) {
          val = this.arena.getVarStartValue(i);
        }
        this.parameters.set(name, val);
      }
      this.stateVars = new Set(cachedPrep.stateVars);
      this.derivativeVars = new Set(cachedPrep.derivativeVars);
      this.dummyDerivatives = new Set(cachedPrep.dummyDerivatives);
      const cachedMeta = cachedPantelidesMeta.get(this.arena);
      if (cachedMeta) {
        this.allDifferentialStates = new Set(cachedMeta.allStates);
        this.pantelidesStateSelectionMap = new Map(cachedMeta.stateSelectionMap);
      } else {
        this.allDifferentialStates = new Set(this.stateVars);
        for (const dd of this.dummyDerivatives) this.allDifferentialStates.add(dd);
        this.pantelidesStateSelectionMap = new Map();
      }
      this.sortedEquations = cachedPrep.sortedEquations;
      this.blocks = cachedPrep.blocks;
      this.executionBlocks = cachedPrep.executionBlocks;
      if (!this.preValuesByStringId || this.preValuesByStringId.length < this.arena.interner.size + 4096) {
        this.preValuesByStringId = new Float64Array(this.arena.interner.size + 4096);
      } else {
        this.preValuesByStringId.fill(0);
      }
      simArena._delayHistory = new Map();
      this.finishPrepareSubsystems();
      return;
    }

    this.arena.isMutatedBySim = true;
    simArena._delayHistory = new Map();
    if (!this.preValuesByStringId || this.preValuesByStringId.length < this.arena.interner.size + 4096) {
      this.preValuesByStringId = new Float64Array(this.arena.interner.size + 4096);
    } else {
      this.preValuesByStringId.fill(0);
    }
    resolveArenaParameters(this.arena, this.parameters, this.parameterVars, this.stateVars, preOverrides);
    if (lowerVectorsInterpolateInArena(this.arena, this.parameters) > 0) {
      resolveArenaParameters(this.arena, this.parameters, this.parameterVars, this.stateVars, preOverrides);
    }
    resolveArenaKinematicVelocities(this.arena, this.parameters, this.parameterVars, this.eliminatedDerVars);
    reduceArenaAffineStateConstraints(this.arena, this.parameters, this.parameterVars, this.eliminatedDerVars);
    reduceArenaBilinearVolumeStates(this.arena, this.parameterVars, this.eliminatedDerVars);
    identifyArenaDerivatives(
      this.arena,
      this.stateVars,
      this.derivativeVars,
      this.parameterVars,
      this.eliminatedDerVars,
    );

    // Analyze synchronous clocked partitions before Pantelides & continuous BLT
    // so clocked equations and discretized continuous controller states are
    // scheduled strictly by the synchronous clock runtime rather than continuous BLT.
    this.clockedRuntime = ArenaClockedRuntime.analyze(
      this.arena,
      this.parameters,
      this.parameterVars,
      this.stateVars,
      this.derivativeVars,
    );
    this.digitalRuntime = ArenaDigitalRuntime.analyze(this.arena, this.parameters);
    const hiddenClockedEqs: number[] = [];
    let bltKnownVars = this.parameterVars;
    const preBltWhenClauses = extractArenaWhenClauses(this.arena);
    if (preBltWhenClauses.length > 0) {
      const whenKnown = new Set<number>(this.parameterVars);
      let addedWhenKnown = false;
      for (const clause of preBltWhenClauses) {
        for (const action of clause.actions) {
          if (action.type !== "assign" || action.targetNameId === undefined) continue;
          const name = this.arena.interner.resolve(action.targetNameId);
          if (!name) continue;
          const vIdx = this.arena.getVarIdxByName(name);
          if (vIdx >= 0 && !this.stateVars.has(vIdx) && !this.derivativeVars.has(vIdx) && !whenKnown.has(vIdx)) {
            whenKnown.add(vIdx);
            addedWhenKnown = true;
          }
        }
      }
      if (addedWhenKnown) {
        bltKnownVars = whenKnown;
      }
    }
    const arenaExports = this.arena as unknown as {
      exports?: { dae_setEqRemoved?: (ptr: number, eqIdx: number, removed: boolean) => void };
      ptr?: number;
      removedEquations?: Set<number>;
    };
    if (this.clockedRuntime?.hasClocks) {
      for (const dv of this.clockedRuntime.discretizedStateVars) {
        this.stateVars.delete(dv);
      }
      for (const dd of this.clockedRuntime.discretizedDerVars) {
        this.derivativeVars.delete(dd);
      }
      for (const eqIdx of this.clockedRuntime.clockedEqIndices) {
        if (!this.arena.isEqRemoved(eqIdx)) {
          hiddenClockedEqs.push(eqIdx);
          this.arena.markEqRemoved(eqIdx);
        }
      }
      bltKnownVars = new Set(bltKnownVars);
      for (const cv of this.clockedRuntime.clockedVarIndices) {
        bltKnownVars.add(cv);
      }
    }

    for (let v = 0; v < this.arena.varCount; v++) {
      if (this.arena.isVarRemoved(v)) continue;
      if (
        this.arena.getVarCausality(v) === Causality.Input &&
        !this.stateVars.has(v) &&
        !this.derivativeVars.has(v) &&
        !bltKnownVars.has(v) &&
        !this.arena.getVarName(v).includes(".") &&
        (this.arena.getVarExpression(v) ?? -1) < 0
      ) {
        if (bltKnownVars === this.parameterVars) {
          bltKnownVars = new Set(bltKnownVars);
        }
        bltKnownVars.add(v);
      }
    }

    this.bltKnownVars = bltKnownVars;

    // Arena-Native Pantelides Index Reduction
    if (this.skipPantelides) {
      this.dummyDerivatives = new Set<number>();
      this.pantelidesStateSelectionMap = new Map<number, number>();
    } else if (this.arena.eqCount > 200 || this.arena.varCount > 200) {
      const pantelidesRes = reduceArenaSparsePantelides(
        this.arena,
        this.stateVars,
        this.derivativeVars,
        bltKnownVars,
        this.parameters,
      );
      this.dummyDerivatives = pantelidesRes.dummyDerivatives;
      this.pantelidesStateSelectionMap = pantelidesRes.stateSelectionMap;
    } else {
      const pantelidesRes = pantelidesIndexReductionArena(
        this.arena,
        this.stateVars,
        this.derivativeVars,
        bltKnownVars,
        {
          statePriority: (v: number) => getStateDummyPriorityScore(this.arena, v, this.parameters),
        },
      );
      this.dummyDerivatives = pantelidesRes.dummyDerivatives;
      this.pantelidesStateSelectionMap = pantelidesRes.stateSelectionMap ?? new Map<number, number>();
      // Catch high-index algebraic constraints (e.g. Index-3 holonomic chains or differentiated
      // smooth/IfElse states like Media setSmoothState) that the dense small-model Pantelides pass missed.
      if (this.stateVars.size > this.dummyDerivatives.size) {
        const sparseFallback = reduceArenaSparsePantelides(
          this.arena,
          this.stateVars,
          this.derivativeVars,
          bltKnownVars,
          this.parameters,
          this.dummyDerivatives,
          this.pantelidesStateSelectionMap,
        );
        for (const dd of sparseFallback.dummyDerivatives) {
          this.dummyDerivatives.add(dd);
        }
        for (const [eq, st] of sparseFallback.stateSelectionMap) {
          if (!this.pantelidesStateSelectionMap.has(eq)) {
            this.pantelidesStateSelectionMap.set(eq, st);
          }
        }
      }
    }

    this.allDifferentialStates = new Set(this.stateVars);

    // Arena-Native BLT / Bipartite Matching
    const bltRes = performBltTransformationArena(
      this.arena,
      this.allDifferentialStates,
      this.dummyDerivatives,
      bltKnownVars,
    );
    this.sortedEquations = bltRes.sortedEquations;
    this.blocks = bltRes.blocks;

    // Demote dummy derivatives from stateVars so execution blocks and the ODE integrator treat them as algebraic
    for (const dd of this.dummyDerivatives) {
      this.stateVars.delete(dd);
    }

    buildArenaExecutionBlocks(
      this.arena,
      this.blocks,
      this.sortedEquations,
      this.stateVars,
      this.derivativeVars,
      this.executionBlocks,
      this.dummyDerivatives,
    );
    if (!this.clockedRuntime?.hasClocks && !this.digitalRuntime?.hasDigitalEvents) {
      materializeSynchronousWhenBindingsArena(this.arena, this.executionBlocks, this.allDifferentialStates);
    }
    cachedPantelidesMeta.set(this.arena, {
      allStates: new Set(this.allDifferentialStates),
      stateSelectionMap: new Map(this.pantelidesStateSelectionMap),
    });
    if (!this.clockedRuntime?.hasClocks) {
      simArena._cachedSimPrep = {
        parameters: new Map(this.parameters),
        parameterVars: new Set(this.parameterVars),
        stateVars: new Set(this.stateVars),
        derivativeVars: new Set(this.derivativeVars),
        dummyDerivatives: new Set(this.dummyDerivatives),
        sortedEquations: this.sortedEquations,
        blocks: this.blocks,
        executionBlocks: this.executionBlocks,
      };
    } else {
      simArena._cachedSimPrep = undefined;
    }

    this.finishPrepareSubsystems();

    if (hiddenClockedEqs.length > 0) {
      for (const eqIdx of hiddenClockedEqs) {
        if (typeof arenaExports.exports?.dae_setEqRemoved === "function" && arenaExports.ptr !== undefined) {
          arenaExports.exports.dae_setEqRemoved(arenaExports.ptr, eqIdx, false);
        }
        arenaExports.removedEquations?.delete(eqIdx);
      }
    }
  }

  private finishPrepareSubsystems(): void {
    this.whenClauses = extractArenaWhenClauses(this.arena);
    const stateNameIds = new Set<number>();
    for (const vIdx of this.stateVars) {
      stateNameIds.add(this.arena.getVarNameId(vIdx));
    }
    const unwrapPreForStates = (exprId: number, targetStates: Set<number>): number => {
      if (exprId < 0 || exprId === 0xffffffff) return exprId;
      const k = this.arena.getExprKind(exprId);
      if (k === ExprKind.Pre) {
        const inner = this.arena.getExprData1(exprId);
        if (
          inner >= 0 &&
          this.arena.getExprKind(inner) === ExprKind.Name &&
          targetStates.has(this.arena.getExprData1(inner))
        ) {
          return inner;
        }
        return exprId;
      }
      if (k === ExprKind.Binary) {
        const l = this.arena.getExprLeft(exprId);
        const r = this.arena.getExprRight(exprId);
        const nl = unwrapPreForStates(l, targetStates);
        const nr = unwrapPreForStates(r, targetStates);
        return nl !== l || nr !== r
          ? this.arena.addBinaryExpr(this.arena.getExprData1(exprId) as BinOp, nl, nr)
          : exprId;
      }
      if (k === ExprKind.Unary) {
        const l = this.arena.getExprLeft(exprId);
        const nl = unwrapPreForStates(l, targetStates);
        return nl !== l ? this.arena.addUnaryExpr(this.arena.getExprData1(exprId), nl) : exprId;
      }
      if (k === ExprKind.Negate) {
        const l = this.arena.getExprLeft(exprId);
        const nl = unwrapPreForStates(l, targetStates);
        return nl !== l ? this.arena.addNegateExpr(nl) : exprId;
      }
      if (k === ExprKind.IfElse) {
        const c = this.arena.getExprData1(exprId);
        const t = this.arena.getExprLeft(exprId);
        const f = this.arena.getExprRight(exprId);
        const nc = unwrapPreForStates(c, targetStates);
        const nt = unwrapPreForStates(t, targetStates);
        const nf = unwrapPreForStates(f, targetStates);
        return nc !== c || nt !== t || nf !== f ? this.arena.addIfElse(nc, nt, nf) : exprId;
      }
      if (k === ExprKind.Call) {
        const argc = this.arena.getExprRight(exprId);
        if (argc > 0) {
          const args: number[] = [];
          let changed = false;
          for (let a = 0; a < argc; a++) {
            const orig = this.arena.getExprLeft(exprId + a);
            const next = unwrapPreForStates(orig, targetStates);
            if (next !== orig) changed = true;
            args.push(next);
          }
          if (changed) return this.arena.addCallExpr(this.arena.getExprData1(exprId), args);
        }
      }
      return exprId;
    };

    for (const clause of this.whenClauses) {
      // Lower Modelica vector when-conditions `when {c1, c2, ...}` (`ExprKind.ArrayCtor`) into
      // `c1 or c2 or ...` so initial(), event indicators, and runtime evaluators treat them as scalar booleans.
      const cid = clause.conditionExprId;
      if (cid >= 0 && this.arena.getExprKind(cid) === ExprKind.ArrayCtor) {
        const count = this.arena.getExprData1(cid);
        if (count > 0) {
          const redirect = this.arena.getExprRight(cid);
          const baseId = redirect >= 0 && redirect !== 0xffffffff ? redirect : cid;
          let terms: number[] = [];
          for (let a = 0; a < count; a++) {
            terms.push(this.arena.getExprLeft(a === 0 ? cid : baseId + a));
          }
          while (terms.length > 1) {
            const next: number[] = [];
            for (let t = 0; t < terms.length; t += 2) {
              next.push(
                t + 1 < terms.length ? this.arena.addBinaryExpr(BinOp.Or, terms[t]!, terms[t + 1]!) : terms[t]!,
              );
            }
            terms = next;
          }
          clause.conditionExprId = terms[0]!;
        }
      }
      // For `y_last = f * pre(x); reinit(x, 0)` (e.g. Mean/RootMeanSquare/Harmonic blocks),
      // `pre(x)` on a continuous state preceding `reinit(x, ...)` denotes `x(t_event^-)` prior to reinit.
      const reinitedBeforeIdx = new Map<number, number>();
      for (let i = 0; i < clause.actions.length; i++) {
        const act = clause.actions[i]!;
        if (act.type === "reinit" && stateNameIds.has(act.targetNameId) && !reinitedBeforeIdx.has(act.targetNameId)) {
          reinitedBeforeIdx.set(act.targetNameId, i);
        }
      }
      if (reinitedBeforeIdx.size > 0) {
        for (let i = 0; i < clause.actions.length; i++) {
          const act = clause.actions[i]!;
          if (act.type !== "assign") continue;
          const activeStates = new Set<number>();
          for (const [sid, rIdx] of reinitedBeforeIdx) {
            if (i < rIdx) activeStates.add(sid);
          }
          if (activeStates.size > 0) {
            act.exprId = unwrapPreForStates(act.exprId, activeStates);
          }
        }
      }
    }
    // Alias direct `sample(...)` when-clause conditions to discrete Boolean variables so `eventCb`
    // latches `wasActive = true` across all events at the same sample instant (preventing double-firing
    // when multiple zero-crossings cluster within `1e-7`s), while `refreshSampleWhenClauses` clears
    // `wasActive = false` once time leaves the `1e-5`s neighborhood.
    const rawSampleCondByClause = new Map<number, number>();
    const hasDirectSampleCall = (exprId: number): boolean => {
      if (exprId < 0) return false;
      const k = this.arena.getExprKind(exprId);
      if (k === ExprKind.Call) {
        if (this.arena.interner.resolve(this.arena.getExprData1(exprId)) === "sample") return true;
        const argc = this.arena.getExprRight(exprId);
        const first = this.arena.getExprLeft(exprId);
        for (let a = 0; a < argc; a++) {
          if (hasDirectSampleCall(a === 0 ? first : this.arena.getExprLeft(exprId + a))) return true;
        }
        return false;
      }
      if (k === ExprKind.Binary) {
        return (
          hasDirectSampleCall(this.arena.getExprLeft(exprId)) || hasDirectSampleCall(this.arena.getExprRight(exprId))
        );
      }
      if (k === ExprKind.Unary || k === ExprKind.Negate) {
        return hasDirectSampleCall(this.arena.getExprLeft(exprId));
      }
      if (k === ExprKind.IfElse) {
        return (
          hasDirectSampleCall(this.arena.getExprData1(exprId)) ||
          hasDirectSampleCall(this.arena.getExprLeft(exprId)) ||
          hasDirectSampleCall(this.arena.getExprRight(exprId))
        );
      }
      return false;
    };
    if (!this.clockedRuntime?.hasClocks) {
      for (let cIdx = 0; cIdx < this.whenClauses.length; cIdx++) {
        const clause = this.whenClauses[cIdx]!;
        if (!hasDirectSampleCall(clause.conditionExprId)) continue;
        const rawCond = clause.conditionExprId;
        rawSampleCondByClause.set(cIdx, rawCond);
        const condName = `$ms_sample_cond_${cIdx}`;
        const condNameId = this.arena.interner.intern(condName);
        let condVarIdx = this.arena.getVarIdxByName(condName);
        const condNameExprId = this.arena.addNameExpr(condName);
        if (condVarIdx < 0) {
          condVarIdx = this.arena.addVariable(condNameId, VarType.Boolean, Variability.Discrete, Causality.Local, 0);
          this.arena.addEquation(EqKind.Simple, condNameExprId, rawCond);
          this.executionBlocks.push({ type: "single", varIdx: condVarIdx, exprId: rawCond });
        }
        clause.conditionExprId = condNameExprId;
      }
    }

    this.assertions = extractArenaAssertions(this.arena);
    this.eventIndicators = extractArenaEventIndicators(
      this.arena,
      this.whenClauses,
      this.parameters,
      this.clockedRuntime,
    );
    // When a zero-threshold `v` appears in both `(v > 0)` and `(v < 0)` (such as friction/gear
    // relative velocities), `extractArenaEventIndicators` merges them into one bidirectional `v - 0`
    // indicator whose boundary bias picks only one side (e.g. `-2e-9` for `>`). Starting at `v == 0`
    // and sliding negative then misses the `0 -> -` crossing completely. Add a directional `-1`
    // indicator `(v + 2e-8)` so leaving zero toward negative values always triggers the event.
    {
      const gtZeroVars = new Set<number>();
      const ltZeroVars = new Set<number>();
      const seenScan = new Set<number>();
      const scanRelOp = (id: number): void => {
        if (id < 0 || id === 0xffffffff || seenScan.has(id)) return;
        seenScan.add(id);
        const k = this.arena.getExprKind(id);
        if (k === ExprKind.Binary) {
          const op = this.arena.getExprData1(id) as BinOp;
          const l = this.arena.getExprLeft(id);
          const r = this.arena.getExprRight(id);
          if (op === BinOp.Gt || op === BinOp.Lt) {
            if (l >= 0 && r >= 0 && this.arena.getExprKind(l) === ExprKind.Name) {
              const rk = this.arena.getExprKind(r);
              const rZero =
                (rk === ExprKind.RealLiteral && this.arena.getExprRealValue(r) === 0) ||
                (rk === ExprKind.IntLiteral && this.arena.getExprData1(r) === 0);
              if (rZero) {
                const nid = this.arena.getExprData1(l);
                const vi = this.arena.lookupVariable(nid);
                if (vi !== undefined && vi >= 0 && this.arena.getVarType(vi) === VarType.Real) {
                  if (op === BinOp.Gt) gtZeroVars.add(nid);
                  else ltZeroVars.add(nid);
                }
              }
            }
          }
          scanRelOp(l);
          scanRelOp(r);
        } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
          scanRelOp(this.arena.getExprLeft(id));
        } else if (k === ExprKind.IfElse) {
          scanRelOp(this.arena.getExprData1(id));
          scanRelOp(this.arena.getExprLeft(id));
          scanRelOp(this.arena.getExprRight(id));
        }
      };
      for (let eqIdx = 0; eqIdx < this.arena.eqCount; eqIdx++) {
        if (this.arena.isEqRemoved(eqIdx) || this.arena.isEqInitial(eqIdx)) continue;
        scanRelOp(this.arena.getEqLhs(eqIdx));
        scanRelOp(this.arena.getEqRhs(eqIdx));
      }
      for (const nid of ltZeroVars) {
        if (!gtZeroVars.has(nid)) continue;
        const nameExpr = this.arena.addExpression(ExprKind.Name, nid, 0, 0);
        const epsZeroExpr = this.arena.addBinaryExpr(BinOp.Sub, nameExpr, this.arena.addRealLiteral(-2e-8));
        this.eventIndicators.push({
          exprId: epsZeroExpr,
          prevValue: 0,
          direction: -1,
          clauseIndices: [],
        });
      }
    }
    // Merge duplicate `sample(start, interval)` event indicators that share identical schedules so all
    // synchronized `when sample(...)` clauses (e.g. Mean/RMS/Harmonic blocks) fire together on a single crossing.
    if (this.eventIndicators.length > 1 && this.parameters.size >= 0) {
      const paramEnv = new Float64Array(Math.max(this.arena.interner.size + 16, 256));
      for (const [pName, pVal] of this.parameters) {
        const sid = this.arena.interner.lookup(pName);
        if (sid !== undefined && sid < paramEnv.length) paramEnv[sid] = pVal;
      }
      const sampleGroups = new Map<string, number>();
      const mergedIndicators: typeof this.eventIndicators = [];
      for (const ei of this.eventIndicators) {
        const ek = this.arena.getExprKind(ei.exprId);
        const isSample =
          ek === ExprKind.Call &&
          this.arena.interner.resolve(this.arena.getExprData1(ei.exprId)) === "sample" &&
          this.arena.getExprRight(ei.exprId) >= 2;
        if (isSample) {
          const sStart = evaluateArenaRuntime(this.arena, this.arena.getExprLeft(ei.exprId), paramEnv);
          const sInt = evaluateArenaRuntime(this.arena, this.arena.getExprLeft(ei.exprId + 1), paramEnv);
          if (Number.isFinite(sStart) && Number.isFinite(sInt) && sInt > 0) {
            const key = `${sStart.toPrecision(12)}|${sInt.toPrecision(12)}`;
            const existingIdx = sampleGroups.get(key);
            if (existingIdx !== undefined) {
              const target = mergedIndicators[existingIdx]!;
              if (ei.clauseIndices && ei.clauseIndices.length > 0) {
                const seen = new Set(target.clauseIndices ?? []);
                for (const ci of ei.clauseIndices) seen.add(ci);
                target.clauseIndices = Array.from(seen);
              }
              continue;
            }
            sampleGroups.set(key, mergedIndicators.length);
          }
        }
        mergedIndicators.push(ei);
      }
      this.eventIndicators = mergedIndicators;
    }
    gateGuardedEventIndicatorsArena(this.arena, this.eventIndicators, this.executionBlocks);

    // Track all when-clauses driven by `sample(start, interval)` (including alias variables like
    // `sampleTrigger = sample(...)` in Mean/RMS/Harmonic blocks) and wrap `sampleNextTimeByIdx` so:
    //   1. Once continuous time moves out of the narrow sample tolerance window (`cond === 0`), `wasActive`
    //      is cleared so the next sample pulse can fire even if another event triggers slightly early.
    //   2. A concurrent non-sample event within `-1e-6` before `curNext` cannot silently bump
    //      `sampleNextTimeByIdx` past `curNext` without its `when sample(...)` clauses having fired.
    this.timeStringId = this.arena.interner.intern("time");
    const sampleClauseSet = new Set<number>();
    this.sampleEiByClause.clear();
    for (let eiIdx = 0; eiIdx < this.eventIndicators.length; eiIdx++) {
      const ei = this.eventIndicators[eiIdx]!;
      const ek = this.arena.getExprKind(ei.exprId);
      const isSample =
        ek === ExprKind.Call &&
        this.arena.interner.resolve(this.arena.getExprData1(ei.exprId)) === "sample" &&
        this.arena.getExprRight(ei.exprId) >= 2;
      if (isSample && ei.clauseIndices) {
        for (const ci of ei.clauseIndices) {
          sampleClauseSet.add(ci);
          if (!this.sampleEiByClause.has(ci)) this.sampleEiByClause.set(ci, eiIdx);
        }
      }
    }
    this.sampleWhenClauseIndices = Array.from(sampleClauseSet);
    this.sampleLastActiveTime.clear();
    this.preBufferReady = false;
    this.preReadyNameId = this.arena.interner.intern("$ms_pre_ready");
    if (!this.preValuesByStringId || this.preValuesByStringId.length < this.arena.interner.size + 4096) {
      this.preValuesByStringId = new Float64Array(this.arena.interner.size + 4096);
    } else {
      this.preValuesByStringId.fill(0);
    }
    for (let i = 0; i < this.arena.varCount; i++) {
      if (this.arena.isVarRemoved(i)) continue;
      const nid = this.arena.getVarNameId(i);
      if (nid < 0 || nid >= this.preValuesByStringId.length) continue;
      const nm = this.arena.interner.resolve(nid);
      const sv =
        nm !== undefined && this.parameters.has(nm) ? this.parameters.get(nm)! : this.arena.getVarStartValue(i);
      if (Number.isFinite(sv)) {
        this.preValuesByStringId[nid] = sv;
      }
    }
    if (!this.clockedRuntime?.hasClocks) {
      for (const blk of this.executionBlocks) {
        if (blk.type === "single" && this.arena.getVarType(blk.varIdx) === VarType.Boolean) {
          // Do not wrap top-level non-strict comparisons (`<=` / `>=`) with sub-eps hysteresis:
          // a clamped signal reaching 0.0 cleanly (e.g. `brake.fn <= 0`) would otherwise stay
          // trapped inside `|fn - 0| < 1e-9` forever at pre(free).
          const bKind = blk.exprId >= 0 ? this.arena.getExprKind(blk.exprId) : -1;
          const bOp = bKind === ExprKind.Binary ? (this.arena.getExprData1(blk.exprId) as BinOp) : -1;
          if (bOp === BinOp.Lte || bOp === BinOp.Gte) continue;
          const vName = this.arena.getVarName(blk.varIdx);
          blk.exprId = guardSubEpsBooleanRelations(this.arena, blk.exprId, vName, this.preReadyNameId);
        }
      }
    }
    void rawSampleCondByClause;

    const rawSampleMap = new Map<number, number>();
    this.sampleNextTimeByIdx = new Proxy(rawSampleMap, {
      get: (target, prop) => {
        if (prop === "set") {
          return (eiIdx: number, nextSample: number) => {
            const curNext = target.get(eiIdx);
            if (curNext !== undefined && this.lastEvalEnv && this.timeStringId >= 0) {
              const curTime = this.lastEvalEnv[this.timeStringId];
              if (curTime !== undefined && Number.isFinite(curTime) && curTime < curNext - 1e-9) {
                const cIdxs = this.eventIndicators[eiIdx]?.clauseIndices;
                const anyFiredHere =
                  cIdxs?.some((ci) => {
                    const clause = this.whenClauses[ci];
                    if (!clause) return false;
                    if (clause.wasActive) return true;
                    return (
                      evaluateArenaRuntime(
                        this.arena,
                        clause.conditionExprId,
                        this.lastEvalEnv!,
                        this.preValuesByStringId,
                      ) !== 0
                    );
                  }) ?? false;
                if (!anyFiredHere) {
                  return this.sampleNextTimeByIdx;
                }
              }
            }
            target.set(eiIdx, nextSample);
            return this.sampleNextTimeByIdx;
          };
        }
        const val = Reflect.get(target, prop, target);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    this.prevStateMachineTime = -1;
    this.stateMachineRuntimes = extractArenaStateMachines(this.arena);
    this.prepareFmuMappings();
    this.frictionStateMappings = prepareArenaFrictionMappings(this.arena, this.stateVars, this.parameters);
    this.compiledBlocks = compileArenaBlocks(this.internalHost);
    this.initDummyConstraintGroups();
  }

  private initDummyConstraintGroups(): void {
    this.dummyConstraintGroups = [];
    if (this.dummyDerivatives.size === 0 || this.pantelidesStateSelectionMap.size === 0) {
      return;
    }

    // Identify velocity states (`der(q) = v`) so position constraints and velocity constraints
    // remain strictly partitioned into separate differential-level groups.
    const velocityStates = new Set<number>();
    const velAliasesOfPosVar = new Map<number, number[]>();
    for (let eqIdx = 0; eqIdx < this.arena.eqCount; eqIdx++) {
      if (this.arena.isEqRemoved(eqIdx) || this.arena.getEqKind(eqIdx) !== EqKind.Simple) continue;
      const lhs = this.arena.getEqLhs(eqIdx);
      const rhs = this.arena.getEqRhs(eqIdx);
      let derSide = -1;
      let valSide = -1;
      if (this.arena.getExprKind(lhs) === ExprKind.Der) {
        derSide = lhs;
        valSide = rhs;
      } else if (this.arena.getExprKind(rhs) === ExprKind.Der) {
        derSide = rhs;
        valSide = lhs;
      }
      if (derSide < 0 || this.arena.getExprKind(valSide) !== ExprKind.Name) continue;
      const inner = this.arena.getExprData1(derSide);
      if (this.arena.getExprKind(inner) !== ExprKind.Name) continue;
      const qIdx = this.arena.lookupVariable(this.arena.getExprData1(inner));
      const vIdx = this.arena.lookupVariable(this.arena.getExprData1(valSide));
      if (qIdx >= 0 && vIdx >= 0 && this.allDifferentialStates.has(qIdx) && this.allDifferentialStates.has(vIdx)) {
        velocityStates.add(vIdx);
        let list = velAliasesOfPosVar.get(qIdx);
        if (!list) {
          list = [];
          velAliasesOfPosVar.set(qIdx, list);
        }
        if (!list.includes(vIdx)) list.push(vIdx);
      }
    }

    // Build acyclic algebraic definitions (`nameId -> rhsExprId`) so constraints coupled via
    // intermediate algebraic kinematics (e.g. `r_rel = f(q); r_rel = 0`) still expose exact state Jacobians.
    const algExprByNameId = new Map<number, number>();
    const hasDerInExpr = (rootId: number): boolean => {
      if (rootId < 0) return false;
      const stack = [rootId];
      const seen = new Set<number>();
      while (stack.length > 0) {
        const eid = stack.pop()!;
        if (eid < 0 || seen.has(eid)) continue;
        seen.add(eid);
        const k = this.arena.getExprKind(eid);
        if (k === ExprKind.Der) return true;
        if (k === ExprKind.Binary) {
          stack.push(this.arena.getExprLeft(eid), this.arena.getExprRight(eid));
        } else if (k === ExprKind.Unary || k === ExprKind.Negate) {
          stack.push(this.arena.getExprLeft(eid));
        } else if (k === ExprKind.IfElse) {
          stack.push(this.arena.getExprData1(eid), this.arena.getExprLeft(eid), this.arena.getExprRight(eid));
        } else if (k === ExprKind.Call) {
          const argc = this.arena.getExprRight(eid);
          const firstArg = this.arena.getExprLeft(eid);
          for (let a = 0; a < argc; a++) {
            stack.push(a === 0 ? firstArg : this.arena.getExprLeft(eid + a));
          }
        }
      }
      return false;
    };

    for (let eqIdx = 0; eqIdx < this.arena.eqCount; eqIdx++) {
      if (this.arena.isEqRemoved(eqIdx) || this.arena.getEqKind(eqIdx) !== EqKind.Simple) continue;
      if (this.pantelidesStateSelectionMap.has(eqIdx)) continue;
      const lhs = this.arena.getEqLhs(eqIdx);
      const rhs = this.arena.getEqRhs(eqIdx);
      if (hasDerInExpr(lhs) || hasDerInExpr(rhs)) continue;

      let defNameId = -1;
      let defExpr = -1;
      if (this.arena.getExprKind(lhs) === ExprKind.Name) {
        const nid = this.arena.getExprData1(lhs);
        const vIdx = this.arena.lookupVariable(nid);
        if (
          vIdx >= 0 &&
          !this.allDifferentialStates.has(vIdx) &&
          !this.derivativeVars.has(vIdx) &&
          !this.parameterVars.has(vIdx)
        ) {
          defNameId = nid;
          defExpr = rhs;
        }
      } else if (this.arena.getExprKind(rhs) === ExprKind.Name) {
        const nid = this.arena.getExprData1(rhs);
        const vIdx = this.arena.lookupVariable(nid);
        if (
          vIdx >= 0 &&
          !this.allDifferentialStates.has(vIdx) &&
          !this.derivativeVars.has(vIdx) &&
          !this.parameterVars.has(vIdx)
        ) {
          defNameId = nid;
          defExpr = lhs;
        }
      }
      if (defNameId >= 0 && defExpr >= 0 && !algExprByNameId.has(defNameId)) {
        algExprByNameId.set(defNameId, defExpr);
      }
    }

    const collectTransitiveDeps = (
      exprId: number,
      outStates: Set<number>,
      outAlgOrder: Array<{ nameId: number; exprId: number }>,
      visitedAlg: Set<number>,
      activeAlg: Set<number>,
      directOnly: { value: boolean },
      includeDerVelAliases: boolean,
    ): void => {
      if (includeDerVelAliases && velAliasesOfPosVar.size > 0 && exprId >= 0) {
        const derDeps = new Set<number>();
        collectArenaExprDeps(this.arena, exprId, derDeps, true);
        const nonDerDeps = new Set<number>();
        collectArenaExprDeps(this.arena, exprId, nonDerDeps, false);
        for (const dv of derDeps) {
          if (nonDerDeps.has(dv)) continue;
          const vAliases = velAliasesOfPosVar.get(dv);
          if (vAliases) {
            for (const va of vAliases) outStates.add(va);
          }
        }
      }
      const localDeps = new Set<number>();
      collectArenaExprDeps(this.arena, exprId, localDeps, false);
      for (const v of localDeps) {
        if (this.allDifferentialStates.has(v)) {
          outStates.add(v);
        } else if (!this.derivativeVars.has(v) && !this.parameterVars.has(v)) {
          const nid = this.arena.getVarNameId(v);
          const rhsAlg = algExprByNameId.get(nid);
          if (rhsAlg !== undefined) {
            directOnly.value = false;
            if (!visitedAlg.has(nid) && !activeAlg.has(nid)) {
              activeAlg.add(nid);
              collectTransitiveDeps(
                rhsAlg,
                outStates,
                outAlgOrder,
                visitedAlg,
                activeAlg,
                directOnly,
                includeDerVelAliases,
              );
              activeAlg.delete(nid);
              visitedAlg.add(nid);
              outAlgOrder.push({ nameId: nid, exprId: rhsAlg });
            }
          }
        }
      }
    };

    const earlierCandidates = new Set<number>();
    const rawEntries: Array<{
      eqIdx: number;
      dummyVar: number;
      isVelGroup: boolean;
      candidates: number[];
      algOrder: Array<{ nameId: number; exprId: number }>;
      directOnly: boolean;
    }> = [];

    const exprHasNameId = (exprId: number, targetId: number, seen = new Set<number>()): boolean => {
      if (exprId < 0 || seen.has(exprId)) return false;
      seen.add(exprId);
      const k = this.arena.getExprKind(exprId);
      if (k === ExprKind.Name) return this.arena.getExprData1(exprId) === targetId;
      if (k === ExprKind.Der) {
        const inner = this.arena.getExprData1(exprId);
        return inner >= 0 && this.arena.getExprKind(inner) === ExprKind.Name
          ? this.arena.getExprData1(inner) === targetId
          : exprHasNameId(this.arena.getExprLeft(exprId), targetId, seen);
      }
      if (k === ExprKind.Binary) {
        return (
          exprHasNameId(this.arena.getExprLeft(exprId), targetId, seen) ||
          exprHasNameId(this.arena.getExprRight(exprId), targetId, seen)
        );
      }
      if (k === ExprKind.Unary || k === ExprKind.Negate || k === ExprKind.Pre) {
        const l = this.arena.getExprLeft(exprId);
        return exprHasNameId(l >= 0 ? l : this.arena.getExprData1(exprId), targetId, seen);
      }
      if (k === ExprKind.IfElse) {
        return (
          exprHasNameId(this.arena.getExprData1(exprId), targetId, seen) ||
          exprHasNameId(this.arena.getExprLeft(exprId), targetId, seen) ||
          exprHasNameId(this.arena.getExprRight(exprId), targetId, seen)
        );
      }
      if (k === ExprKind.Call) {
        const argc = this.arena.getExprRight(exprId);
        const first = this.arena.getExprLeft(exprId);
        for (let i = 0; i < argc; i++) {
          const arg = i === 0 ? first : this.arena.getExprLeft(exprId + i);
          if (arg >= 0 && exprHasNameId(arg, targetId, seen)) return true;
        }
      }
      return false;
    };

    for (const [eqIdx, dummyVar] of this.pantelidesStateSelectionMap) {
      if (this.arena.isEqRemoved(eqIdx)) continue;
      // Skip explicit defining equations `dummyVar = rhs` where ∂(eq)/∂(dummyVar) ≡ ±1 always;
      // keeping them out avoids merging e.g. w_a/r_0/revolute.phi into 0 = |Q|^2 - 1 groups.
      const eqLhs = this.arena.getEqLhs(eqIdx);
      const eqRhs = this.arena.getEqRhs(eqIdx);
      const dummyNid = this.arena.getVarNameId(dummyVar);
      if (
        (this.arena.getExprKind(eqLhs) === ExprKind.Name &&
          this.arena.getExprData1(eqLhs) === dummyNid &&
          !exprHasNameId(eqRhs, dummyNid)) ||
        (this.arena.getExprKind(eqRhs) === ExprKind.Name &&
          this.arena.getExprData1(eqRhs) === dummyNid &&
          !exprHasNameId(eqLhs, dummyNid))
      ) {
        continue;
      }
      const isVelGroup = velocityStates.has(dummyVar);
      const transStates = new Set<number>();
      const algOrder: Array<{ nameId: number; exprId: number }> = [];
      const visitedAlg = new Set<number>();
      const activeAlg = new Set<number>();
      const directOnly = { value: true };

      collectTransitiveDeps(
        this.arena.getEqLhs(eqIdx),
        transStates,
        algOrder,
        visitedAlg,
        activeAlg,
        directOnly,
        isVelGroup,
      );
      collectTransitiveDeps(
        this.arena.getEqRhs(eqIdx),
        transStates,
        algOrder,
        visitedAlg,
        activeAlg,
        directOnly,
        isVelGroup,
      );

      const allStates = Array.from(transStates);
      // Strictly keep candidates at the same differential level AND never pull in variables
      // already committed as dummy derivatives in another equation outside this group,
      // nor `StateSelect.always` variables (`score <= -15000`).
      const sameLevel = allStates.filter(
        (v) =>
          velocityStates.has(v) === isVelGroup &&
          (!this.dummyDerivatives.has(v) || v === dummyVar) &&
          (v === dummyVar || getStateDummyPriorityScore(this.arena, v, this.parameters) > -15000),
      );
      if (sameLevel.length < 2 || !sameLevel.includes(dummyVar)) {
        continue;
      }
      const fresh = sameLevel.filter((v) => !earlierCandidates.has(v));
      const candidates = fresh.length >= 2 && fresh.includes(dummyVar) ? fresh : sameLevel;
      if (candidates.length <= 1 || !candidates.includes(dummyVar)) {
        continue;
      }
      for (const c of candidates) {
        earlierCandidates.add(c);
      }
      rawEntries.push({ eqIdx, dummyVar, isVelGroup, candidates, algOrder, directOnly: directOnly.value });
    }

    const grouped: Array<{
      isVelGroup: boolean;
      eqIdxs: number[];
      candSet: Set<number>;
      dummySet: Set<number>;
      algOrderMap: Map<number, number>;
      directOnly: boolean;
    }> = [];
    for (const entry of rawEntries) {
      const matchingIndices: number[] = [];
      for (let gi = 0; gi < grouped.length; gi++) {
        if (grouped[gi]!.isVelGroup !== entry.isVelGroup) continue;
        if (entry.candidates.some((c) => grouped[gi]!.candSet.has(c))) {
          matchingIndices.push(gi);
        }
      }
      let targetGroup: (typeof grouped)[number];
      if (matchingIndices.length === 0) {
        targetGroup = {
          isVelGroup: entry.isVelGroup,
          eqIdxs: [],
          candSet: new Set<number>(),
          dummySet: new Set<number>(),
          algOrderMap: new Map<number, number>(),
          directOnly: true,
        };
        grouped.push(targetGroup);
      } else {
        targetGroup = grouped[matchingIndices[0]!]!;
        for (let k = matchingIndices.length - 1; k >= 1; k--) {
          const mergeIdx = matchingIndices[k]!;
          const other = grouped[mergeIdx]!;
          for (const e of other.eqIdxs) targetGroup.eqIdxs.push(e);
          for (const c of other.candSet) targetGroup.candSet.add(c);
          for (const d of other.dummySet) targetGroup.dummySet.add(d);
          for (const [nid, eid] of other.algOrderMap) {
            if (!targetGroup.algOrderMap.has(nid)) targetGroup.algOrderMap.set(nid, eid);
          }
          if (!other.directOnly) targetGroup.directOnly = false;
          grouped.splice(mergeIdx, 1);
        }
      }
      targetGroup.eqIdxs.push(entry.eqIdx);
      for (const c of entry.candidates) targetGroup.candSet.add(c);
      targetGroup.dummySet.add(entry.dummyVar);
      for (const item of entry.algOrder) {
        if (!targetGroup.algOrderMap.has(item.nameId)) targetGroup.algOrderMap.set(item.nameId, item.exprId);
      }
      if (!entry.directOnly) targetGroup.directOnly = false;
    }

    for (const g of grouped) {
      const m = g.eqIdxs.length;
      if (g.dummySet.size !== m) continue;
      // Sort candidates so higher dummy-priority vars (never/avoid/unfixed) break QR ties before prefer/always
      const candidateVarIdxs = Array.from(g.candSet)
        .filter(
          (v) =>
            (!this.dummyDerivatives.has(v) || g.dummySet.has(v)) &&
            (g.dummySet.has(v) || getStateDummyPriorityScore(this.arena, v, this.parameters) > -15000),
        )
        .sort((a, b) => {
          const diff =
            getStateDummyPriorityScore(this.arena, b, this.parameters) -
            getStateDummyPriorityScore(this.arena, a, this.parameters);
          return diff !== 0 ? diff : a - b;
        });
      const n = candidateVarIdxs.length;
      if (n <= m) continue;
      const resExprIds: number[] = [];
      for (let r = 0; r < m; r++) {
        const eqIdx = g.eqIdxs[r]!;
        resExprIds.push(this.arena.addBinaryExpr(BinOp.Sub, this.arena.getEqLhs(eqIdx), this.arena.getEqRhs(eqIdx)));
      }
      let jacobianExprIds: number[][] | null = null;
      if (g.directOnly && g.algOrderMap.size === 0) {
        jacobianExprIds = [];
        for (let r = 0; r < m; r++) {
          const resExpr = resExprIds[r]!;
          const rowExprs: number[] = [];
          for (let c = 0; c < n; c++) {
            const candNameId = this.arena.getVarNameId(candidateVarIdxs[c]!);
            rowExprs.push(differentiateArenaExpression(this.arena, resExpr, candNameId));
          }
          jacobianExprIds.push(rowExprs);
        }
      }
      const algOrder = Array.from(g.algOrderMap.entries()).map(([nameId, exprId]) => ({ nameId, exprId }));
      this.dummyConstraintGroups.push({
        eqIdxs: g.eqIdxs,
        candidateVarIdxs,
        jacobianExprIds,
        resExprIds,
        algOrder,
        selector: new DynamicDummyDerivativeSelector(n, m, 1e6, 0.02),
        currentDummySet: new Set(g.dummySet),
      });
    }
  }

  /** Returns true when Mattsson-Söderlind dynamic dummy-derivative monitoring is active. */
  public hasDynamicDummySelector(): boolean {
    return this.dummyConstraintGroups.length > 0;
  }

  /** Compute minimum QR diagonal pivot of the m x m submatrix G[:, cols]. */
  private evalDummySubsetPivot(G: number[][], cols: number[], m: number): number {
    if (cols.length !== m || m <= 0) return 0;
    if (m === 1) return Math.abs(G[0]?.[cols[0]!] ?? 0);
    const work: number[][] = cols.map((c) => Array.from({ length: m }, (_, r) => G[r]?.[c] ?? 0));
    let minR = Infinity;
    for (let j = 0; j < m; j++) {
      const v = work[j]!;
      for (let k = 0; k < j; k++) {
        const qk = work[k]!;
        let dot = 0;
        for (let r = 0; r < m; r++) dot += qk[r]! * v[r]!;
        for (let r = 0; r < m; r++) v[r] = v[r]! - dot * qk[r]!;
      }
      const norm = Math.hypot(...v);
      if (norm < minR) minR = norm;
      if (norm > 1e-15) {
        for (let r = 0; r < m; r++) v[r] = v[r]! / norm;
      }
    }
    return minR;
  }

  /**
   * Evaluates constraint Jacobians at `valuesByStringId` and switches the active dummy-derivative
   * partition whenever a pivot approaches singularity or a better-conditioned partition is required.
   * Returns true if the partition changed and BLT/execution blocks were rebuilt.
   */
  public reselectDummyDerivativesIfNeeded(valuesByStringId: Float64Array): boolean {
    if (this.dummyConstraintGroups.length === 0) return false;
    let anyChanged = false;
    const nextDummyDerivatives = new Set<number>(this.dummyDerivatives);

    let dualVars: Dual[] | null = null;
    const getDualVars = (): Dual[] => {
      if (dualVars) return dualVars;
      const len = Math.max(this.arena.interner.size, valuesByStringId.length);
      dualVars = new Array<Dual>(len);
      for (let i = 0; i < len; i++) {
        const val = i < valuesByStringId.length ? (valuesByStringId[i] ?? 0) : 0;
        dualVars[i] = Dual.constant(Number.isFinite(val) ? val : 0);
      }
      return dualVars;
    };

    for (const group of this.dummyConstraintGroups) {
      const m = group.eqIdxs.length;
      const n = group.candidateVarIdxs.length;
      const G: number[][] = Array.from({ length: m }, () => new Array<number>(n).fill(0));
      if (group.jacobianExprIds) {
        for (let r = 0; r < m; r++) {
          const row = G[r]!;
          const exprRow = group.jacobianExprIds[r]!;
          for (let c = 0; c < n; c++) {
            const val = evaluateArenaRuntime(this.arena, exprRow[c]!, valuesByStringId, this.preValuesByStringId);
            row[c] = Number.isFinite(val) ? val : 0;
          }
        }
      } else {
        const dVars = getDualVars();
        for (let c = 0; c < n; c++) {
          const candNameId = this.arena.getVarNameId(group.candidateVarIdxs[c]!);
          const baseVal = candNameId < valuesByStringId.length ? (valuesByStringId[candNameId] ?? 0) : 0;
          dVars[candNameId] = new Dual(Number.isFinite(baseVal) ? baseVal : 0, 1);
          for (let a = 0; a < group.algOrder.length; a++) {
            const alg = group.algOrder[a]!;
            const res = evaluateArenaDualExpression(this.arena, alg.exprId, dVars);
            dVars[alg.nameId] = res ?? Dual.constant(0);
          }
          for (let r = 0; r < m; r++) {
            const res = evaluateArenaDualExpression(this.arena, group.resExprIds[r]!, dVars);
            const dot = res?.dot ?? 0;
            G[r]![c] = Number.isFinite(dot) ? dot : 0;
          }
          dVars[candNameId] = Dual.constant(Number.isFinite(baseVal) ? baseVal : 0);
          for (let a = 0; a < group.algOrder.length; a++) {
            const alg = group.algOrder[a]!;
            const av = alg.nameId < valuesByStringId.length ? (valuesByStringId[alg.nameId] ?? 0) : 0;
            dVars[alg.nameId] = Dual.constant(Number.isFinite(av) ? av : 0);
          }
        }
      }

      // Row-normalize Jacobian so equation scaling does not falsely trigger dummy swaps
      const Gnorm: number[][] = G.map((row) => {
        let maxAbs = 0;
        for (let c = 0; c < n; c++) {
          const a = Math.abs(row[c] ?? 0);
          if (a > maxAbs) maxAbs = a;
        }
        const inv = maxAbs > 1e-12 ? 1 / maxAbs : 1;
        return row.map((v) => v * inv);
      });

      const curCols: number[] = [];
      for (let c = 0; c < n; c++) {
        if (group.currentDummySet.has(group.candidateVarIdxs[c]!)) curCols.push(c);
      }
      // Record initial row max across active columns so large derivatives on unrelated nonlinear
      // candidates (e.g. d(w_a)/d(phi) = |w|) do not shrink unit-coefficient rows into false swaps.
      let initRowMax = this.dummyGroupInitRowMax.get(group);
      if (!initRowMax) {
        initRowMax = new Array<number>(m);
        for (let r = 0; r < m; r++) {
          let rMax = 0;
          for (const c of curCols) {
            const a = Math.abs(G[r]?.[c] ?? 0);
            if (a > rMax) rMax = a;
          }
          initRowMax[r] = rMax > 1e-12 ? rMax : 1;
        }
        this.dummyGroupInitRowMax.set(group, initRowMax);
      }

      const Gself: number[][] = G.map((row, r) => {
        let scale = initRowMax[r]!;
        for (const c of curCols) {
          const a = Math.abs(row[c] ?? 0);
          if (a > scale) scale = a;
        }
        const inv = scale > 1e-12 ? 1 / scale : 1;
        return row.map((v) => v * inv);
      });

      const curPivot = this.evalDummySubsetPivot(Gself, curCols, m);
      const swapThreshold = m === 1 ? 0.25 : 0.15;
      if (curPivot >= swapThreshold) {
        continue;
      }

      const partition = group.selector.selectPartition(Gnorm);
      const chosenVars = new Set(partition.dummyDerIndices.map((idx) => group.candidateVarIdxs[idx]!));
      const newPivotG = this.evalDummySubsetPivot(Gnorm, partition.dummyDerIndices, m);
      const GnextSelf: number[][] = G.map((row, r) => {
        let scale = initRowMax[r]!;
        for (const c of partition.dummyDerIndices) {
          const a = Math.abs(row[c] ?? 0);
          if (a > scale) scale = a;
        }
        const inv = scale > 1e-12 ? 1 / scale : 1;
        return row.map((v) => v * inv);
      });
      const newPivotSelf = this.evalDummySubsetPivot(GnextSelf, partition.dummyDerIndices, m);
      if (newPivotG <= 0.05 || newPivotSelf <= Math.max(curPivot * 1.5, swapThreshold)) {
        continue;
      }

      const differs =
        chosenVars.size !== group.currentDummySet.size ||
        Array.from(chosenVars).some((v) => !group.currentDummySet.has(v));

      if (differs) {
        for (const oldV of group.currentDummySet) {
          nextDummyDerivatives.delete(oldV);
        }
        for (const newV of chosenVars) {
          nextDummyDerivatives.add(newV);
        }
        group.currentDummySet = chosenVars;
        anyChanged = true;
      }
    }

    if (!anyChanged) return false;

    this.dummyDerivatives = nextDummyDerivatives;
    this.stateVars = new Set(this.allDifferentialStates);
    for (const dd of this.dummyDerivatives) {
      this.stateVars.delete(dd);
    }

    const bltRes = performBltTransformationArena(
      this.arena,
      this.allDifferentialStates,
      this.dummyDerivatives,
      this.bltKnownVars,
    );
    this.sortedEquations = bltRes.sortedEquations;
    this.blocks = bltRes.blocks;
    this.executionBlocks = [];
    buildArenaExecutionBlocks(
      this.arena,
      this.blocks,
      this.sortedEquations,
      this.stateVars,
      this.derivativeVars,
      this.executionBlocks,
      this.dummyDerivatives,
    );
    if (!this.clockedRuntime?.hasClocks && !this.digitalRuntime?.hasDigitalEvents) {
      materializeSynchronousWhenBindingsArena(this.arena, this.executionBlocks, this.allDifferentialStates);
    }
    this.compiledBlocks = compileArenaBlocks(this.internalHost);
    this._cachedFlatBytecode = null;
    this.algebraicSolver.resetWarmStart();
    this.discreteEventEpoch = allocateDiscreteEventEpoch();
    this.frictionStateMappings = prepareArenaFrictionMappings(this.arena, this.stateVars, this.parameters);
    return true;
  }

  private buildDynamicStateIdLists(): { stateStringIds: number[]; derivStringIds: number[] } {
    const stateStringIds: number[] = [];
    const derivStringIds: number[] = [];
    for (const varIdx of this.stateVars) {
      if (this.dummyDerivatives.has(varIdx)) continue;
      const name = this.arena.getVarName(varIdx);
      stateStringIds.push(this.arena.getVarNameId(varIdx));
      derivStringIds.push(this.arena.interner.intern(`der(${name})`));
    }
    return { stateStringIds, derivStringIds };
  }

  /**
   * Directly integrates an unconstrained preserved vector ODE without expanding
   * variables or execution blocks in linear memory.
   */
  public simulateVector(options?: ArenaSimulateOptions): ArenaSimulationResult {
    return runPreservedVectorODE(this.arena, this.vectorStates, options);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // FMU Co-Simulation Bridge
  // ─────────────────────────────────────────────────────────────────────────

  /** Build the prefix→subsystem mappings from the FMU registry. */
  private prepareFmuMappings(): void {
    this.fmuMappings = [];

    // Auto-register FMU subsystems from arena.extensionMetadata.fmuInstances if present
    const fmuInstances = this.arena.extensionMetadata?.["fmuInstances"] as FmuInstanceMetadata[] | undefined;
    if (Array.isArray(fmuInstances) && fmuInstances.length > 0) {
      if (!this.fmuRegistry) {
        this.fmuRegistry = new FmuSubsystemRegistry();
      }
      for (const inst of fmuInstances) {
        if (!this.fmuRegistry.has(inst.instanceName)) {
          const sub =
            this.fmuLoader?.(inst.fmuPath, inst) ??
            new DefaultFmuSubsystem(inst.instanceName || "fmu", inst.inputs, inst.outputs, inst.parameters);
          this.fmuRegistry.register(inst.instanceName, sub);
        }
      }
    }

    if (!this.fmuRegistry) return;

    for (const [prefix, subsystem] of this.fmuRegistry.entries()) {
      const inputIds = subsystem.inputNames.map((n) => this.arena.interner.intern(prefix ? `${prefix}.${n}` : n));
      const outputIds = subsystem.outputNames.map((n) => this.arena.interner.intern(prefix ? `${prefix}.${n}` : n));
      this.fmuMappings.push({ prefix, subsystem, inputIds, outputIds });
    }
  }

  /**
   * Drive all registered FMU subsystems for one communication step.
   */
  private stepFmuSubsystems(valuesByStringId: Float64Array, currentTime: number, stepSize: number): void {
    for (const mapping of this.fmuMappings) {
      const inputs = new Map<string, number>();
      for (let i = 0; i < mapping.subsystem.inputNames.length; i++) {
        const nameId = mapping.inputIds[i];
        if (nameId !== undefined) {
          inputs.set(mapping.subsystem.inputNames[i] ?? "", valuesByStringId[nameId] ?? 0);
        }
      }

      mapping.subsystem.setInputs(inputs);
      mapping.subsystem.doStep(currentTime, stepSize);
      const outputs = mapping.subsystem.getOutputs();

      for (let i = 0; i < mapping.subsystem.outputNames.length; i++) {
        const nameId = mapping.outputIds[i];
        const outName = mapping.subsystem.outputNames[i] ?? "";
        if (nameId !== undefined) {
          valuesByStringId[nameId] = outputs.get(outName) ?? 0;
        }
      }
    }
  }

  /**
   * Initialize all registered FMU subsystems. Should be called once before
   * the integration loop begins (after prepare() and before simulate()).
   */
  public initializeFmuSubsystems(startTime: number, stopTime: number, stepSize: number): void {
    for (const mapping of this.fmuMappings) {
      if (typeof mapping.subsystem.setParameter !== "function") continue;
      for (const paramName of mapping.subsystem.parameterNames) {
        const fullName = mapping.prefix ? `${mapping.prefix}.${paramName}` : paramName;
        let val = this.parameters.get(fullName);
        if (val === undefined) {
          const varIdx = this.arena.getVarIdxByName(fullName);
          if (varIdx >= 0) {
            val = this.arena.getVarStartValue(varIdx);
          }
        }
        if (val !== undefined && Number.isFinite(val)) {
          mapping.subsystem.setParameter(paramName, val);
        }
      }
    }
    this.fmuRegistry?.initializeAll(startTime, stopTime, stepSize);
  }

  /** Terminate all registered FMU subsystems (cleanup). */
  public terminateFmuSubsystems(): void {
    this.fmuRegistry?.terminateAll();
  }

  /**
   * Placeholder hook for evaluating explicit derivative equations (now scheduled
   * directly inside the topological BLT execution blocks).
   */
  public evaluateDerivativeEquations(valuesByStringId: Float64Array): void {
    const eliminatedDerExprs = (this.arena as SimDAEBuilder)._eliminatedDerExprs;
    if (eliminatedDerExprs && eliminatedDerExprs.size > 0) {
      for (const [derNameId, exprId] of eliminatedDerExprs) {
        valuesByStringId[derNameId] = evaluateArenaRuntime(this.arena, exprId, valuesByStringId);
      }
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Bytecode & WASM Simulation Loop
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Prepares and caches the flat linear bytecode representation of execution blocks
   * along with WebAssembly linear memory allocations if available.
   */
  public prepareFlatBytecode(): FlatBytecodeCache | null {
    return prepareArenaFlatBytecode(this.internalHost);
  }

  /**
   * Determines whether the current model can be integrated directly inside WebAssembly linear memory
   * using sim_runBytecodeSimulationLoop without host context-switching.
   */
  public canRunWasmSimulationLoop(): boolean {
    if (this.dummyDerivatives.size > 0 || this.clockedRuntime?.hasClocks) return false;
    return canRunArenaWasmSimulationLoop(this.internalHost);
  }

  /**
   * Runs the full time-stepping simulation loop directly in WebAssembly linear memory,
   * generating a zero-copy trajectory buffer and eliminating per-step host transitions.
   */
  public runWasmSimulationLoop(
    steps: number,
    step: number,
    valuesByStringId: Float64Array,
    stateStringIds: number[],
    derivStringIds: number[],
    timeId: number,
    options?: {
      solver?: string | undefined;
      atol?: number | undefined;
      rtol?: number | undefined;
      safetySpec?:
        | {
            invariants?: Array<{ expr: string }>;
            guarantees?: Array<{ expr: string }>;
            [key: string]: unknown;
          }
        | undefined;
      safetyMode?: string | undefined;
      intervalMode?: boolean | undefined;
      outputStringIds?: number[] | undefined;
    },
  ): ReturnType<typeof runArenaWasmSimulationLoop> {
    return runArenaWasmSimulationLoop(
      this.internalHost,
      steps,
      step,
      valuesByStringId,
      stateStringIds,
      derivStringIds,
      timeId,
      options,
    );
  }

  /**
   * Runs fused simulation + trajectory scoring in WebAssembly linear memory via `sim_runBytecodeAndScore`.
   */
  public runWasmSimulationAndScore(
    steps: number,
    step: number,
    valuesByStringId: Float64Array,
    stateStringIds: number[],
    derivStringIds: number[],
    timeId: number,
    options?: Parameters<typeof runArenaWasmSimulationAndScore>[7],
  ): WasmSimulationAndScoreResult {
    return runArenaWasmSimulationAndScore(
      this.internalHost,
      steps,
      step,
      valuesByStringId,
      stateStringIds,
      derivStringIds,
      timeId,
      options,
    );
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Block Evaluation, Hybrid Events & Safety Barriers
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Evaluates all topological BLT execution blocks (`single` assignments and `system` algebraic loops)
   * in causal order, updating `valuesByStringId` in-place via the JIT-compiled closure when available.
   */
  private refreshSampleWhenClauses(valuesByStringId: Float64Array): void {
    if (this.sampleWhenClauseIndices.length === 0) return;
    const curTime = this.timeStringId >= 0 ? (valuesByStringId[this.timeStringId] ?? 0) : 0;
    for (let i = 0; i < this.sampleWhenClauseIndices.length; i++) {
      const cIdx = this.sampleWhenClauseIndices[i]!;
      const clause = this.whenClauses[cIdx];
      if (!clause) continue;
      if (clause.wasActive) {
        let activeT = this.sampleLastActiveTime.get(cIdx);
        if (activeT === undefined) {
          activeT = curTime;
          this.sampleLastActiveTime.set(cIdx, activeT);
        }
        const eiIdx = this.sampleEiByClause.get(cIdx);
        const curNext = eiIdx !== undefined ? this.sampleNextTimeByIdx.get(eiIdx) : undefined;
        const clearDelay =
          curNext !== undefined && curNext > activeT + 2e-5 ? Math.max(1e-5, 0.5 * (curNext - activeT)) : 1e-5;
        if (
          curTime - activeT >= clearDelay &&
          evaluateArenaRuntime(this.arena, clause.conditionExprId, valuesByStringId, this.preValuesByStringId) === 0
        ) {
          clause.wasActive = false;
          this.sampleLastActiveTime.delete(cIdx);
        }
      } else {
        this.sampleLastActiveTime.delete(cIdx);
      }
    }
  }

  private getOrBuildMixedRepairMeta(block: SystemExecBlock): MixedRepairMeta | null {
    const cached = this.mixedRepairMetaMap.get(block);
    if (cached !== undefined) return cached;

    const m = block.vars.length;
    if (m < 2 || block.eqIdxs.length !== m) {
      this.mixedRepairMetaMap.set(block, null);
      return null;
    }

    const discByNameId = new Map<number, boolean>();
    const contVars: number[] = [];
    for (let i = 0; i < m; i++) {
      const vIdx = block.vars[i]!;
      const vt = this.arena.getVarType(vIdx);
      if (vt === VarType.Boolean || vt === VarType.Integer || vt === VarType.Enumeration) {
        discByNameId.set(this.arena.getVarNameId(vIdx), vt === VarType.Boolean);
      } else {
        contVars.push(vIdx);
      }
    }

    if (discByNameId.size === 0 || contVars.length === 0) {
      this.mixedRepairMetaMap.set(block, null);
      return null;
    }

    const exprHasContRealRef = (id: number, seen = new Set<number>()): boolean => {
      if (id < 0 || seen.has(id)) return false;
      seen.add(id);
      const k = this.arena.getExprKind(id);
      if (k === ExprKind.Name) {
        const nm = this.arena.interner.resolve(this.arena.getExprData1(id));
        if (!nm || nm === "time") return false;
        const vi = this.arena.getVarIdxByName(nm);
        if (vi < 0) return false;
        const vb = this.arena.getVarVariability(vi);
        return (
          this.arena.getVarType(vi) === VarType.Real && vb !== Variability.Parameter && vb !== Variability.Constant
        );
      }
      if (k === ExprKind.Der) return true;
      if (k === ExprKind.Binary) {
        return (
          exprHasContRealRef(this.arena.getExprLeft(id), seen) || exprHasContRealRef(this.arena.getExprRight(id), seen)
        );
      }
      if (k === ExprKind.Unary || k === ExprKind.Negate) return exprHasContRealRef(this.arena.getExprLeft(id), seen);
      if (k === ExprKind.IfElse) {
        return (
          exprHasContRealRef(this.arena.getExprData1(id), seen) ||
          exprHasContRealRef(this.arena.getExprLeft(id), seen) ||
          exprHasContRealRef(this.arena.getExprRight(id), seen)
        );
      }
      if (k === ExprKind.Call) {
        const argc = this.arena.getExprRight(id);
        const first = this.arena.getExprLeft(id);
        for (let a = 0; a < argc; a++) {
          if (exprHasContRealRef(a === 0 ? first : this.arena.getExprLeft(id + a), seen)) return true;
        }
      }
      return false;
    };

    const discAssignments: MixedDiscAssign[] = [];
    const assignedDisc = new Set<number>();
    const contEqIdxs: number[] = [];
    const preReadyId = this.arena.interner.intern("$ms_pre_ready");

    for (let i = 0; i < m; i++) {
      const eqIdx = block.eqIdxs[i]!;
      const lhsId = this.arena.getEqLhs(eqIdx);
      const rhsId = this.arena.getEqRhs(eqIdx);
      let matchedNid: number | undefined;
      let defExprId = -1;
      if (lhsId >= 0 && this.arena.getExprKind(lhsId) === ExprKind.Name) {
        const lid = this.arena.getExprData1(lhsId);
        if (discByNameId.has(lid) && !assignedDisc.has(lid)) {
          matchedNid = lid;
          defExprId = rhsId;
        }
      }
      if (matchedNid === undefined && rhsId >= 0 && this.arena.getExprKind(rhsId) === ExprKind.Name) {
        const rid = this.arena.getExprData1(rhsId);
        if (discByNameId.has(rid) && !assignedDisc.has(rid)) {
          matchedNid = rid;
          defExprId = lhsId;
        }
      }
      if (matchedNid !== undefined && defExprId >= 0) {
        assignedDisc.add(matchedNid);
        const isBool = discByNameId.get(matchedNid)!;
        const isDriverBool = isBool && exprHasContRealRef(defExprId);
        let effExprId = defExprId;
        if (isBool && preReadyId >= 0) {
          const vName = this.arena.interner.resolve(matchedNid) ?? "";
          effExprId = guardSubEpsBooleanRelations(this.arena, defExprId, vName, preReadyId);
        }
        discAssignments.push({ nameId: matchedNid, defExprId: effExprId, isBool, isDriverBool });
      } else {
        contEqIdxs.push(eqIdx);
      }
    }

    if (discAssignments.length !== discByNameId.size || contEqIdxs.length !== contVars.length) {
      this.mixedRepairMetaMap.set(block, null);
      return null;
    }

    const contResIds = new Int32Array(contEqIdxs.length);
    for (let i = 0; i < contEqIdxs.length; i++) {
      const eqIdx = contEqIdxs[i]!;
      contResIds[i] = this.arena.addBinaryExpr(BinOp.Sub, this.arena.getEqLhs(eqIdx), this.arena.getEqRhs(eqIdx));
    }
    const blockNameIds = new Int32Array(m);
    for (let i = 0; i < m; i++) {
      blockNameIds[i] = this.arena.getVarNameId(block.vars[i]!);
    }

    const meta: MixedRepairMeta = {
      discAssignments,
      contBlock: { type: "system", eqIdxs: contEqIdxs, vars: contVars },
      contResIds,
      blockNameIds,
    };
    this.mixedRepairMetaMap.set(block, meta);
    return meta;
  }

  /**
   * Solves a system execution block and repairs mixed discrete/continuous cycles
   * (such as coupled stick-slip friction elements) when the primary solver stops with
   * discrete equation mismatches.
   */
  public solveSystemBlockWithMixedRepair(block: SystemExecBlock, valuesByStringId: Float64Array): void {
    this.algebraicSolver.solveNewtonBlock(block, valuesByStringId);
    const meta = this.getOrBuildMixedRepairMeta(block);
    if (!meta) return;

    const normDisc = (raw: number, isBool: boolean): number => {
      if (!Number.isFinite(raw)) return 0;
      return isBool ? (raw >= 0.5 ? 1 : 0) : Math.round(raw);
    };

    const disc = meta.discAssignments;
    const d = disc.length;
    const preEnv = this.preValuesByStringId;
    const curVals = new Int32Array(d);
    const targVals = new Int32Array(d);

    const evalMismatch = (): number => {
      let mismatches = 0;
      for (let i = 0; i < d; i++) {
        const da = disc[i]!;
        const cv = normDisc(valuesByStringId[da.nameId] ?? 0, da.isBool);
        const tv = normDisc(evaluateArenaRuntime(this.arena, da.defExprId, valuesByStringId, preEnv), da.isBool);
        curVals[i] = cv;
        targVals[i] = tv;
        if (cv !== tv) mismatches++;
      }
      return mismatches;
    };

    const initialMismatch = evalMismatch();
    if (initialMismatch === 0) return;

    const evalMaxContRes = (): number => {
      let maxR = 0;
      for (let i = 0; i < meta.contResIds.length; i++) {
        const r = evaluateArenaRuntime(this.arena, meta.contResIds[i]!, valuesByStringId, preEnv);
        if (!Number.isFinite(r)) return Infinity;
        const ar = Math.abs(r);
        if (ar > maxR) maxR = ar;
      }
      return maxR;
    };

    const m = meta.blockNameIds.length;
    const bestSnapshot = new Float64Array(m);
    for (let i = 0; i < m; i++) {
      bestSnapshot[i] = valuesByStringId[meta.blockNameIds[i]!] ?? 0;
    }
    let bestMismatch = initialMismatch;
    let bestContR = evalMaxContRes();

    // Identify continuous-threshold Boolean drivers; recompute pure Boolean/mode combinators from them.
    let driverIndices: number[] = [];
    for (let i = 0; i < d; i++) {
      if (disc[i]!.isDriverBool) driverIndices.push(i);
    }
    if (driverIndices.length === 0) {
      for (let i = 0; i < d; i++) {
        if (disc[i]!.isBool) driverIndices.push(i);
      }
    }
    if (driverIndices.length > 6) {
      const variedSet = new Set<number>();
      for (let i = 0; i < d; i++) {
        if (disc[i]!.isDriverBool && curVals[i] !== targVals[i]) variedSet.add(i);
      }
      const traceEnv = new Float64Array(valuesByStringId);
      for (let step = 0; step < 3; step++) {
        let changed = false;
        for (let i = 0; i < d; i++) {
          const da = disc[i]!;
          const nv = normDisc(evaluateArenaRuntime(this.arena, da.defExprId, traceEnv, preEnv), da.isBool);
          if (nv !== normDisc(traceEnv[da.nameId] ?? 0, da.isBool)) {
            traceEnv[da.nameId] = nv;
            if (da.isDriverBool) variedSet.add(i);
            changed = true;
          }
        }
        if (!changed) break;
        this.algebraicSolver.solveNewtonBlock(meta.contBlock, traceEnv);
      }
      const narrowed = Array.from(variedSet).slice(0, 6);
      if (narrowed.length > 0) driverIndices = narrowed;
      else driverIndices = driverIndices.slice(0, 6);
    }

    const k = driverIndices.length;
    if (k === 0 || k > 6) return;

    let curMask = 0;
    let unionMask = 0;
    for (let b = 0; b < k; b++) {
      const slot = driverIndices[b]!;
      const cv = curVals[slot] ? 1 : 0;
      const tv = targVals[slot] ? 1 : 0;
      if (cv) curMask |= 1 << b;
      if (cv || tv) unionMask |= 1 << b;
    }

    const driverSet = new Set<number>(driverIndices);
    const numMasks = 1 << k;
    const masks: number[] = [unionMask];
    const popCountDiff = (a: number, b: number): number => {
      let x = a ^ b;
      let c = 0;
      while (x !== 0) {
        c += x & 1;
        x >>>= 1;
      }
      return c;
    };
    const restMasks: number[] = [];
    for (let mask = 0; mask < numMasks; mask++) {
      if (mask !== unionMask && mask !== curMask) restMasks.push(mask);
    }
    restMasks.sort((a, b) => popCountDiff(a, curMask) - popCountDiff(b, curMask));
    masks.push(...restMasks);

    for (const mask of masks) {
      for (let i = 0; i < m; i++) {
        valuesByStringId[meta.blockNameIds[i]!] = bestSnapshot[i]!;
      }
      for (let b = 0; b < k; b++) {
        const da = disc[driverIndices[b]!]!;
        valuesByStringId[da.nameId] = (mask >> b) & 1;
      }
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i < d; i++) {
          if (driverSet.has(i)) continue;
          const da = disc[i]!;
          valuesByStringId[da.nameId] = normDisc(
            evaluateArenaRuntime(this.arena, da.defExprId, valuesByStringId, preEnv),
            da.isBool,
          );
        }
      }

      this.algebraicSolver.solveNewtonBlock(meta.contBlock, valuesByStringId);
      const contR = evalMaxContRes();
      const mm = evalMismatch();

      if (mm === 0 && contR < 1e-6) {
        return;
      }
      if (
        Number.isFinite(contR) &&
        (contR < 1e-4
          ? bestContR >= 1e-4 || mm < bestMismatch || (mm === bestMismatch && contR < bestContR)
          : bestContR >= 1e-4 && (mm < bestMismatch || (mm === bestMismatch && contR < bestContR)))
      ) {
        bestMismatch = mm;
        bestContR = contR;
        for (let i = 0; i < m; i++) {
          bestSnapshot[i] = valuesByStringId[meta.blockNameIds[i]!] ?? 0;
        }
      }
    }

    for (let i = 0; i < m; i++) {
      valuesByStringId[meta.blockNameIds[i]!] = bestSnapshot[i]!;
    }
  }

  public evaluateBlocks(valuesByStringId: Float64Array): void {
    this.blockEvalCount++;
    this.lastEvalEnv = valuesByStringId;
    if (this.preReadyNameId >= 0 && this.preReadyNameId < valuesByStringId.length) {
      valuesByStringId[this.preReadyNameId] = this.preBufferReady ? 1 : 0;
    }
    if (this.compiledBlocks) {
      this.compiledBlocks(valuesByStringId);
      this.refreshSampleWhenClauses(valuesByStringId);
      return;
    }
    for (const block of this.executionBlocks) {
      if (block.type === "single") {
        const val = this.clockedRuntime
          ? this.clockedRuntime.evaluateContinuousExpr(block.exprId, valuesByStringId, this.preValuesByStringId)
          : evaluateArenaRuntime(this.arena, block.exprId, valuesByStringId, this.preValuesByStringId);
        const varNameId = this.arena.getVarNameId(block.varIdx);
        valuesByStringId[varNameId] = val;
      } else if (block.type === "system") {
        this.solveSystemBlockWithMixedRepair(block, valuesByStringId);
      }
    }
    this.refreshSampleWhenClauses(valuesByStringId);
  }

  private executeStateMachines(valuesByStringId: Float64Array): void {
    this.prevStateMachineTime = executeArenaStateMachines(
      this.arena,
      this.stateMachineRuntimes,
      valuesByStringId,
      this.preValuesByStringId,
      this.prevStateMachineTime,
    );
    if (
      this.arena.algorithmSections.length > 0 &&
      !this.clockedRuntime?.hasClocks &&
      !this.digitalRuntime?.hasDigitalEvents
    ) {
      if (!this.algPreBuffer || this.algPreBuffer.length < valuesByStringId.length) {
        this.algPreBuffer = new Float64Array(valuesByStringId);
      }
      const rtState = getArenaRuntimeState(this.arena);
      const prevPre = rtState.preValuesByStringId;
      rtState.preValuesByStringId = this.algPreBuffer;
      const snap = new Float64Array(valuesByStringId);
      executeDigitalAlgorithmSections(this.arena, valuesByStringId, this.algPreBuffer);
      this.algPreBuffer.set(valuesByStringId);
      rtState.preValuesByStringId = prevPre;
      let changed = false;
      for (let k = 0; k < valuesByStringId.length; k++) {
        if (valuesByStringId[k] !== snap[k]) {
          changed = true;
          break;
        }
      }
      if (changed) {
        this.discreteEventEpoch = allocateDiscreteEventEpoch();
        this.evaluateBlocks(valuesByStringId);
      }
    }
  }

  private checkAssertions(valuesByStringId: Float64Array, t: number): void {
    checkArenaAssertions(this.arena, this.assertions, this.warnedAssertions, valuesByStringId, t);
  }

  private processWhenClauses(valuesByStringId: Float64Array): void {
    const hasAlgs = this.arena.algorithmSections.length > 0;
    const preSnap = hasAlgs && this.preValuesByStringId ? new Float64Array(this.preValuesByStringId) : null;
    processArenaWhenClauses(this.internalHost, valuesByStringId);
    if (hasAlgs && preSnap) {
      const rtState = getArenaRuntimeState(this.arena);
      const prevPreRef = rtState.preValuesByStringId;
      for (let algIter = 0; algIter < 4; algIter++) {
        const algPre = algIter === 0 ? preSnap : this.preValuesByStringId;
        rtState.preValuesByStringId = algPre;
        const snap = new Float64Array(valuesByStringId);
        executeDigitalAlgorithmSections(this.arena, valuesByStringId, algPre);
        let changed = false;
        for (let k = 0; k < valuesByStringId.length; k++) {
          if (valuesByStringId[k] !== snap[k]) {
            changed = true;
            break;
          }
        }
        if (!changed) break;
        this.discreteEventEpoch = allocateDiscreteEventEpoch();
        this.evaluateBlocks(valuesByStringId);
        processArenaWhenClauses(this.internalHost, valuesByStringId);
      }
      rtState.preValuesByStringId = prevPreRef ?? this.preValuesByStringId;
    }
  }

  /**
   * Constructs a pure ODE right-hand side closure `(t, y) => dy/dt` for adaptive
   * integrators (Dopri5, Tsit5, BDF, Rodas4P, TR-BDF2).
   */
  private buildRhsFunction(
    valuesByStringId: Float64Array,
    stateStringIds: number[],
    derivStringIds: number[],
    timeId: number,
  ): (t: number, y: number[]) => number[] {
    const n = stateStringIds.length;
    let epochEvalCount = 0;
    let seenEpoch = this.discreteEventEpoch;
    return (t: number, y: number[]): number[] => {
      if (this.discreteEventEpoch !== seenEpoch) {
        seenEpoch = this.discreteEventEpoch;
        epochEvalCount = 0;
      }
      epochEvalCount++;

      // Write state into the environment
      valuesByStringId[timeId] = t;
      for (let i = 0; i < n; i++) {
        valuesByStringId[stateStringIds[i] ?? -1] = y[i] ?? 0;
      }
      // Evaluate all blocks and derivative equations.
      // NOTE: When-clauses and state machines are NOT evaluated here because
      // they have memory (wasActive, activeState) that would be corrupted by
      // the intermediate trial-point evaluations of adaptive RK stages.
      // They are processed exclusively in the event callback.
      this.inAdaptiveTrialStage = epochEvalCount > 1;
      this.algebraicDivergedInTrialStage = false;
      this.evaluateBlocks(valuesByStringId);
      this.evaluateDerivativeEquations(valuesByStringId);
      this.inAdaptiveTrialStage = false;
      if (this.algebraicDivergedInTrialStage) {
        return new Array<number>(n).fill(NaN);
      }
      if (this.fmuMappings.length > 0) this.stepFmuSubsystems(valuesByStringId, t, 0);
      // Do not run checkAssertions inside buildRhsFunction: adaptive trial stages and FD
      // Jacobian perturbations intentionally probe off-trajectory states (accepted steps check
      // assertions in simulate / step / simulateWithDebugger).

      // Read derivatives
      const dydt = new Array<number>(n);
      for (let i = 0; i < n; i++) {
        dydt[i] = valuesByStringId[derivStringIds[i] ?? -1] ?? 0;
      }
      return dydt;
    };
  }

  /**
   * Checks numerical variables against interval bounds, min/max attributes, and domain singularities.
   */
  public checkIntervalSafetyBarriers(
    valuesByStringId: Float64Array,
    stateStringIds: number[],
    currentTime: number,
  ): void {
    checkArenaIntervalSafetyBarriers(this.arena, this.intervalIssues, valuesByStringId, stateStringIds, currentTime);
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Simulation (multi-solver: Euler, RK4, Dopri5, Tsit5, BDF, CVODE, ...)
  // ─────────────────────────────────────────────────────────────────────────

  private advanceFixedStep(
    solver: "euler" | "rk4",
    step: number,
    valuesByStringId: Float64Array,
    stateStringIds: number[],
    derivStringIds: number[],
    timeId: number,
    currentTime: number,
  ): void {
    if (solver === "rk4") {
      const numEi = this.eventIndicators.length;
      if (numEi > 0) {
        const envStart = new Float64Array(valuesByStringId);
        const warmStartVals = new Float64Array(this.algebraicSolver.algWarmStartVals);
        const warmStartValid = new Uint8Array(this.algebraicSolver.algWarmStartValid);
        const eiStart = new Float64Array(numEi);
        for (let k = 0; k < numEi; k++) {
          eiStart[k] = evaluateArenaRuntime(this.arena, this.eventIndicators[k]!.exprId, valuesByStringId);
        }

        this.rk4Step(step, valuesByStringId, stateStringIds, derivStringIds, timeId, currentTime);
        valuesByStringId[timeId] = currentTime + step;
        this.evaluateBlocks(valuesByStringId);

        let crossed = false;
        for (let k = 0; k < numEi; k++) {
          const v0 = eiStart[k]!;
          const v1 = evaluateArenaRuntime(this.arena, this.eventIndicators[k]!.exprId, valuesByStringId);
          if ((v0 > 0 && v1 < 0) || (v0 < 0 && v1 > 0)) {
            crossed = true;
            break;
          }
        }

        if (crossed) {
          let lo = 0;
          let hi = step;
          for (let b = 0; b < 16; b++) {
            const mid = 0.5 * (lo + hi);
            valuesByStringId.set(envStart);
            this.algebraicSolver.restoreWarmStart(warmStartVals, warmStartValid);
            this.rk4Step(mid, valuesByStringId, stateStringIds, derivStringIds, timeId, currentTime);
            valuesByStringId[timeId] = currentTime + mid;
            this.evaluateBlocks(valuesByStringId);
            let midCrossed = false;
            for (let k = 0; k < numEi; k++) {
              const v0 = eiStart[k]!;
              const vm = evaluateArenaRuntime(this.arena, this.eventIndicators[k]!.exprId, valuesByStringId);
              if ((v0 > 0 && vm < 0) || (v0 < 0 && vm > 0)) {
                midCrossed = true;
                break;
              }
            }
            if (midCrossed) {
              hi = mid;
            } else {
              lo = mid;
            }
          }

          // Advance to hi (just past the event crossing), re-evaluate blocks & derivatives, then step remaining time
          valuesByStringId.set(envStart);
          this.algebraicSolver.restoreWarmStart(warmStartVals, warmStartValid);
          this.rk4Step(hi, valuesByStringId, stateStringIds, derivStringIds, timeId, currentTime);
          valuesByStringId[timeId] = currentTime + hi;
          this.evaluateBlocks(valuesByStringId);
          this.evaluateDerivativeEquations(valuesByStringId);
          this.processWhenClauses(valuesByStringId);

          const remStep = step - hi;
          if (remStep > 1e-15) {
            this.rk4Step(remStep, valuesByStringId, stateStringIds, derivStringIds, timeId, currentTime + hi);
          }
        }
      } else {
        this.rk4Step(step, valuesByStringId, stateStringIds, derivStringIds, timeId, currentTime);
      }
    } else {
      // Forward Euler
      const n = stateStringIds.length;
      const y0Euler = new Float64Array(n);
      for (let i = 0; i < n; i++) y0Euler[i] = valuesByStringId[stateStringIds[i] ?? -1] ?? 0;
      for (let i = 0; i < n; i++) {
        const stateId = stateStringIds[i] ?? -1;
        const derivId = derivStringIds[i] ?? -1;
        if (derivId !== -1 && stateId !== -1) {
          valuesByStringId[stateId] = (valuesByStringId[stateId] ?? 0) + step * (valuesByStringId[derivId] ?? 0);
        }
      }
      projectArenaFrictionRestStates(this.frictionStateMappings, y0Euler, valuesByStringId, stateStringIds);
    }
  }

  private makeClockedHostCallbacks(): ClockedEventHostCallbacks {
    return {
      evaluateBlocks: (env) => this.evaluateBlocks(env),
      evaluateDerivativeEquations: (env) => this.evaluateDerivativeEquations(env),
      processWhenClauses: (env) => this.processWhenClauses(env),
      bumpDiscreteEventEpoch: () => {
        this.discreteEventEpoch = allocateDiscreteEventEpoch();
      },
    };
  }

  private advanceFixedStepWithClocks(
    solver: ArenaCpuSolver,
    step: number,
    valuesByStringId: Float64Array,
    stateStringIds: number[],
    derivStringIds: number[],
    timeId: number,
    currentTime: number,
  ): void {
    const fixedSolver: "euler" | "rk4" = solver === "euler" ? "euler" : "rk4";
    const clocked = this.clockedRuntime;
    const digital = this.digitalRuntime;
    if (!clocked?.hasClocks && !digital?.hasDigitalEvents) {
      this.advanceFixedStep(fixedSolver, step, valuesByStringId, stateStringIds, derivStringIds, timeId, currentTime);
      return;
    }
    const callbacks = this.makeClockedHostCallbacks();
    const digitalCallbacks: DigitalEventHostCallbacks = {
      evaluateBlocks: (vals) => {
        this.evaluateBlocks(vals);
        this.evaluateDerivativeEquations(vals);
      },
      processWhenClauses: (vals) => this.processWhenClauses(vals),
      bumpDiscreteEventEpoch: () => {
        this.discreteEventEpoch = allocateDiscreteEventEpoch();
      },
    };
    const rawTicks: number[] = [];
    if (clocked?.hasClocks) {
      rawTicks.push(...clocked.getScheduledTicksInInterval(currentTime, currentTime + step));
    }
    if (digital?.hasDigitalEvents) {
      rawTicks.push(...digital.getEventsInInterval(currentTime, currentTime + step));
    }
    rawTicks.sort((a, b) => a - b);
    const ticks: number[] = [];
    for (const t of rawTicks) {
      if (ticks.length === 0 || t - ticks[ticks.length - 1]! > 1e-12) ticks.push(t);
    }
    let tCur = currentTime;
    for (const tTick of ticks) {
      const subStep = tTick - tCur;
      if (subStep > 1e-15) {
        this.advanceFixedStep(fixedSolver, subStep, valuesByStringId, stateStringIds, derivStringIds, timeId, tCur);
      }
      valuesByStringId[timeId] = tTick;
      this.evaluateBlocks(valuesByStringId);
      this.evaluateDerivativeEquations(valuesByStringId);
      if (clocked?.hasClocks) {
        clocked.stepAtEventTime(tTick, valuesByStringId, this.preValuesByStringId, callbacks, -1, 1, true);
      }
      if (digital?.hasDigitalEvents) {
        digital.stepAtEventTime(tTick, valuesByStringId, this.preValuesByStringId, digitalCallbacks);
      }
      tCur = tTick;
    }
    const rem = currentTime + step - tCur;
    if (rem > 1e-15) {
      this.advanceFixedStep(fixedSolver, rem, valuesByStringId, stateStringIds, derivStringIds, timeId, tCur);
    }
    if (clocked?.hasClocks && clocked.eventClockPartitions.length > 0) {
      const tEnd = currentTime + step;
      valuesByStringId[timeId] = tEnd;
      this.evaluateBlocks(valuesByStringId);
      this.evaluateDerivativeEquations(valuesByStringId);
      clocked.stepAtEventTime(tEnd, valuesByStringId, this.preValuesByStringId, callbacks, -1, 1, true);
    }
    if (digital?.hasDigitalEvents) {
      const tEnd = currentTime + step;
      valuesByStringId[timeId] = tEnd;
      this.evaluateBlocks(valuesByStringId);
      this.evaluateDerivativeEquations(valuesByStringId);
      digital.stepAtEventTime(tEnd, valuesByStringId, this.preValuesByStringId, digitalCallbacks);
    }
  }

  private initializeStartStateAndClocks(valuesByStringId: Float64Array, startTime: number, timeId: number): void {
    if (this.clockedRuntime?.hasClocks) {
      this.clockedRuntime.initialize(valuesByStringId, this.preValuesByStringId, startTime);
    }
    if (this.digitalRuntime?.hasDigitalEvents) {
      this.digitalRuntime.initialize(startTime, valuesByStringId, this.preValuesByStringId);
    }
    valuesByStringId[timeId] = startTime;
    this.preBufferReady = false;
    if (this.preReadyNameId >= 0 && this.preReadyNameId < valuesByStringId.length) {
      valuesByStringId[this.preReadyNameId] = 0;
    }
    this.sampleLastActiveTime.clear();
    this.evaluateBlocks(valuesByStringId);
    this.evaluateDerivativeEquations(valuesByStringId);
    this.preValuesByStringId.set(valuesByStringId);
    this.preBufferReady = true;
    if (this.preReadyNameId >= 0 && this.preReadyNameId < valuesByStringId.length) {
      valuesByStringId[this.preReadyNameId] = 1;
      if (this.preReadyNameId < this.preValuesByStringId.length) {
        this.preValuesByStringId[this.preReadyNameId] = 1;
      }
    }
    for (const clause of this.whenClauses) {
      const condVal = evaluateArenaRuntime(
        this.arena,
        clause.conditionExprId,
        valuesByStringId,
        this.preValuesByStringId,
      );
      clause.wasActive = condVal !== 0;
    }
    if (this.clockedRuntime?.hasClocks) {
      this.clockedRuntime.executeAtStart(
        startTime,
        valuesByStringId,
        this.preValuesByStringId,
        this.makeClockedHostCallbacks(),
      );
    }
    for (const ei of this.eventIndicators) {
      ei.prevValue = evaluateArenaRuntime(this.arena, ei.exprId, valuesByStringId, this.preValuesByStringId);
    }
    getArenaRuntimeState(this.arena).preValuesByStringId = this.preValuesByStringId;
    if (this.arena.algorithmSections.length > 0) {
      this.algPreBuffer = new Float64Array(this.preValuesByStringId);
      executeDigitalAlgorithmSections(this.arena, valuesByStringId, this.algPreBuffer);
      this.algPreBuffer.set(valuesByStringId);
    }
  }

  /**
   * Synchronously integrates the prepared DAE system over `steps` output intervals of width `step`,
   * supporting fixed-step (`"euler"`, `"rk4"`) and adaptive (`"dopri5"`, `"tsit5"`, `"bdf"`,
   * `"rodas4p"`, `"trbdf2"`, `"auto"`) solvers, online STL safety barrier monitors, and interval checks.
   */
  simulate(
    steps: number,
    step: number,
    valuesByStringId: Float64Array,
    stateStringIds: number[],
    derivStringIds: number[],
    options?: {
      solver?: ArenaCpuSolver | undefined;
      atol?: number | undefined;
      rtol?: number | undefined;
      maxWallMs?: number | undefined;
      outputStringIds?: number[] | undefined;
      stlMonitors?: OnlineSTLMonitor[] | undefined;
      earlyTerminateOnViolation?: boolean | undefined;
      intervalBarrierCheck?: boolean | undefined;
      onStepViolation?:
        ((t: number, y: Float64Array, monitor: OnlineSTLMonitor, stepResult: STLStepResult) => void) | undefined;
      callbacks?: IntegratorCallback[] | undefined;
    },
  ) {
    if (this.isVectorMode) {
      return this.simulateVector({
        numberOfIntervals: steps,
        step,
        solver: options?.solver,
      }) as unknown as {
        t: number[];
        y: Float64Array[];
        terminatedEarly: boolean;
        safetyViolations: SafetyViolationRecord[];
        intervalIssues: string[];
      };
    }
    const solver = options?.solver ?? "rk4";
    const timeId = this.arena.interner.intern("time");
    let n = stateStringIds.length;
    const startTime = valuesByStringId[timeId] ?? 0;

    this.syncPreValuesBuffer(valuesByStringId);

    // Execute initial algorithm sections (unless already executed by solveInitialEquationsArena)
    if (!(this.arena as SimDAEBuilder)._initialAlgorithmsExecuted) {
      for (const sec of this.arena.initialAlgorithmSections) {
        executeArenaStatements(this.arena, sec.start, sec.count, valuesByStringId);
      }
    }

    // Initialize when-clause wasActive flags, synchronous clocks, and event indicators
    this.initializeStartStateAndClocks(valuesByStringId, startTime, timeId);

    // ── Adaptive & Quantized-State solvers ──
    if (isAdaptiveArenaSolver(solver)) {
      return runArenaAdaptiveSimulation(
        this.internalHost,
        solver,
        steps,
        step,
        valuesByStringId,
        stateStringIds,
        derivStringIds,
        timeId,
        options,
      );
    }
    if (solver === "cvode") {
      throw new Error("CVODE solver requires simulateAsync instead of simulate");
    }

    // ── Fixed-step solvers (RK4, Euler) ──
    const t_out: number[] = [];
    const y_out: Float64Array[] = [];
    let currentTime = startTime;

    this.safetyViolations = [];
    this.intervalIssues = [];
    const stlMonitors = options?.stlMonitors ?? [];
    for (const m of stlMonitors) m.reset();
    let terminatedEarly = false;

    const callbackDispatcher = new CallbackDispatcher(options?.callbacks, startTime);
    const stateIndexMap = new Map<string, number>();
    for (let i = 0; i < n; i++) {
      const sName = this.arena.interner.resolve(stateStringIds[i]!);
      if (sName) stateIndexMap.set(sName, i);
    }

    // ── In-WASM Simulation Fast Path ──
    if (
      this.dummyDerivatives.size === 0 &&
      (solver === "euler" || solver === "rk4") &&
      stlMonitors.length === 0 &&
      !callbackDispatcher.hasCallbacks &&
      !options?.intervalBarrierCheck &&
      this.whenClauses.length === 0 &&
      this.stateMachineRuntimes.length === 0 &&
      this.fmuMappings.length === 0 &&
      this.arena.algorithmSections.length === 0 &&
      this.frictionStateMappings.length === 0 &&
      this.assertions.length === 0 &&
      this.canRunWasmSimulationLoop()
    ) {
      return this.runWasmSimulationLoop(steps, step, valuesByStringId, stateStringIds, derivStringIds, timeId, options);
    }

    for (let s = 0; s <= steps; s++) {
      valuesByStringId[timeId] = currentTime;
      this.evaluateBlocks(valuesByStringId);
      this.evaluateDerivativeEquations(valuesByStringId);
      this.preValuesByStringId.set(valuesByStringId);
      this.executeStateMachines(valuesByStringId);
      this.processWhenClauses(valuesByStringId);
      if (this.fmuMappings.length > 0) this.stepFmuSubsystems(valuesByStringId, currentTime, step);
      this.checkAssertions(valuesByStringId, currentTime);

      // Run regular algorithm sections
      for (const sec of this.arena.algorithmSections) {
        executeArenaStatements(this.arena, sec.start, sec.count, valuesByStringId);
      }

      // Record output
      const { ids: outIds, signs: outSigns } = resolveArenaOutputs(
        this.arena,
        options?.outputStringIds ?? stateStringIds,
      );
      const currentState = new Float64Array(outIds.length);
      for (let i = 0; i < outIds.length; i++) {
        const raw = valuesByStringId[outIds[i] ?? -1] ?? 0;
        currentState[i] = outSigns ? raw * outSigns[i]! : raw;
      }
      t_out.push(currentTime);
      y_out.push(currentState);

      // ── Safety barrier monitoring (STL) ──
      if (stlMonitors.length > 0) {
        for (const mon of stlMonitors) {
          const stepRes = mon.step(currentTime, currentState);
          if (stepRes.isViolated) {
            this.safetyViolations.push({
              t: currentTime,
              monitorName: mon.options.requirementName ?? "STL Safety Barrier",
              robustness: stepRes.robustness,
              details: `Safety barrier breached at t=${currentTime.toFixed(4)}s: rho=${stepRes.robustness.toFixed(4)} < 0`,
            });
            if (options?.onStepViolation) {
              options.onStepViolation(currentTime, currentState, mon, stepRes);
            }
            if (stepRes.shouldTerminate || options?.earlyTerminateOnViolation) {
              terminatedEarly = true;
              break;
            }
          }
        }
        if (terminatedEarly) break;
      }

      // ── Dynamic Callbacks Dispatch ──
      if (callbackDispatcher.hasCallbacks) {
        const controls = callbackDispatcher.step(currentTime, currentState, stateIndexMap, this.parameters);
        if (controls.discontinuityOccurred) {
          for (let i = 0; i < n; i++) {
            valuesByStringId[stateStringIds[i] ?? -1] = currentState[i] ?? 0;
          }
          this.evaluateBlocks(valuesByStringId);
          this.evaluateDerivativeEquations(valuesByStringId);
        }
        if (controls.terminated) {
          terminatedEarly = true;
          break;
        }
      }

      // ── Interval / singularity barrier check ──
      if (options?.intervalBarrierCheck) {
        this.checkIntervalSafetyBarriers(valuesByStringId, stateStringIds, currentTime);
        if (this.intervalIssues.length > 0 && options?.earlyTerminateOnViolation) {
          terminatedEarly = true;
          break;
        }
      }

      if (s === steps) break;

      if (this.dummyDerivatives.size > 0 && this.reselectDummyDerivativesIfNeeded(valuesByStringId)) {
        const refreshed = this.buildDynamicStateIdLists();
        stateStringIds = refreshed.stateStringIds;
        derivStringIds = refreshed.derivStringIds;
        n = stateStringIds.length;
        stateIndexMap.clear();
        for (let i = 0; i < n; i++) {
          const sName = this.arena.interner.resolve(stateStringIds[i]!);
          if (sName) stateIndexMap.set(sName, i);
        }
        this.evaluateBlocks(valuesByStringId);
        this.evaluateDerivativeEquations(valuesByStringId);
      }

      this.advanceFixedStepWithClocks(
        solver,
        step,
        valuesByStringId,
        stateStringIds,
        derivStringIds,
        timeId,
        currentTime,
      );
      currentTime += step;
    }

    return {
      t: t_out,
      y: y_out,
      terminatedEarly,
      safetyViolations: this.safetyViolations,
      intervalIssues: this.intervalIssues,
    };
  }

  /**
   * Advances the DAE simulation by a single time step (dt).
   *
   * Evaluates algebraic blocks, event indicators, when clauses,
   * advances states using RK4 or Euler, and updates time to t + dt.
   */
  public step(
    dt: number,
    valuesByStringId: Float64Array,
    stateStringIds: number[],
    derivStringIds: number[],
    options?: {
      solver?: "euler" | "rk4" | undefined;
    },
  ): void {
    const solver = options?.solver ?? "rk4";
    const timeId = this.arena.interner.intern("time");
    const currentTime = valuesByStringId[timeId] ?? 0;
    const n = stateStringIds.length;

    this.syncPreValuesBuffer(valuesByStringId);

    // Evaluate at current time
    valuesByStringId[timeId] = currentTime;
    this.evaluateBlocks(valuesByStringId);
    this.evaluateDerivativeEquations(valuesByStringId);
    this.preValuesByStringId.set(valuesByStringId);
    this.executeStateMachines(valuesByStringId);
    this.processWhenClauses(valuesByStringId);
    if (this.fmuMappings.length > 0) this.stepFmuSubsystems(valuesByStringId, currentTime, dt);
    this.checkAssertions(valuesByStringId, currentTime);

    // Run regular algorithm sections
    for (const sec of this.arena.algorithmSections) {
      executeArenaStatements(this.arena, sec.start, sec.count, valuesByStringId);
    }

    // Integrate state variables
    if (solver === "rk4") {
      this.rk4Step(dt, valuesByStringId, stateStringIds, derivStringIds, timeId, currentTime);
    } else {
      const y0Euler = new Float64Array(n);
      for (let i = 0; i < n; i++) y0Euler[i] = valuesByStringId[stateStringIds[i] ?? -1] ?? 0;
      for (let i = 0; i < n; i++) {
        const stateId = stateStringIds[i] ?? -1;
        const derivId = derivStringIds[i] ?? -1;
        if (derivId !== -1 && stateId !== -1) {
          valuesByStringId[stateId] = (valuesByStringId[stateId] ?? 0) + dt * (valuesByStringId[derivId] ?? 0);
        }
      }
      projectArenaFrictionRestStates(this.frictionStateMappings, y0Euler, valuesByStringId, stateStringIds);
    }

    const nextTime = currentTime + dt;
    valuesByStringId[timeId] = nextTime;
    this.evaluateBlocks(valuesByStringId);
    this.evaluateDerivativeEquations(valuesByStringId);
  }

  /**
   * Classical 4th-order Runge-Kutta step.
   * Updates state variables in valuesByStringId in-place.
   */
  public rk4Step(
    h: number,
    vals: Float64Array,
    stateIds: number[],
    derivIds: number[],
    timeId: number,
    t: number,
  ): void {
    const n = stateIds.length;

    // Save initial states
    const y0 = new Float64Array(n);
    for (let i = 0; i < n; i++) y0[i] = vals[stateIds[i] ?? -1] ?? 0;

    // k1 = f(t, y0) — already evaluated by evaluateBlocks + evaluateDerivativeEquations
    const k1 = new Float64Array(n);
    for (let i = 0; i < n; i++) k1[i] = vals[derivIds[i] ?? -1] ?? 0;

    // k2 = f(t + h/2, y0 + h/2 * k1)
    for (let i = 0; i < n; i++) {
      vals[stateIds[i] ?? -1] = (y0[i] as number) + 0.5 * h * (k1[i] as number);
    }
    vals[timeId] = t + 0.5 * h;
    this.evaluateBlocks(vals);
    this.evaluateDerivativeEquations(vals);
    const k2 = new Float64Array(n);
    for (let i = 0; i < n; i++) k2[i] = vals[derivIds[i] ?? -1] ?? 0;

    // k3 = f(t + h/2, y0 + h/2 * k2)
    for (let i = 0; i < n; i++) {
      vals[stateIds[i] ?? -1] = (y0[i] as number) + 0.5 * h * (k2[i] as number);
    }
    this.evaluateBlocks(vals);
    this.evaluateDerivativeEquations(vals);
    const k3 = new Float64Array(n);
    for (let i = 0; i < n; i++) k3[i] = vals[derivIds[i] ?? -1] ?? 0;

    // k4 = f(t + h, y0 + h * k3)
    for (let i = 0; i < n; i++) {
      vals[stateIds[i] ?? -1] = (y0[i] as number) + h * (k3[i] as number);
    }
    vals[timeId] = t + h;
    this.evaluateBlocks(vals);
    this.evaluateDerivativeEquations(vals);
    const k4 = new Float64Array(n);
    for (let i = 0; i < n; i++) k4[i] = vals[derivIds[i] ?? -1] ?? 0;

    // y_new = y0 + (h/6) * (k1 + 2*k2 + 2*k3 + k4)
    for (let i = 0; i < n; i++) {
      vals[stateIds[i] ?? -1] =
        (y0[i] as number) +
        (h / 6.0) * ((k1[i] as number) + 2 * (k2[i] as number) + 2 * (k3[i] as number) + (k4[i] as number));
    }
    projectArenaFrictionRestStates(this.frictionStateMappings, y0, vals, stateIds);
  }

  /**
   * Asynchronously integrates the prepared DAE system over `steps` intervals of size `step`,
   * supporting SUNDIALS CVODE WASM (`solver: "cvode"`), interactive DAP debugger hooks,
   * cooperative event-loop yielding, and `AbortSignal` cancellation.
   */
  async simulateAsync(
    steps: number,
    step: number,
    valuesByStringId: Float64Array,
    stateStringIds: number[],
    derivStringIds: number[],
    options?: {
      signal?: AbortSignal | undefined;
      solver?: ArenaCpuSolver | undefined;
      atol?: number | undefined;
      rtol?: number | undefined;
      maxWallMs?: number | undefined;
      outputStringIds?: number[] | undefined;
    },
  ) {
    const solver = options?.solver ?? "rk4";
    const timeId = this.arena.interner.intern("time");
    const startTime = valuesByStringId[timeId] ?? 0;

    this.syncPreValuesBuffer(valuesByStringId);

    // Execute initial algorithm sections (unless already executed by solveInitialEquationsArena)
    if (!(this.arena as SimDAEBuilder)._initialAlgorithmsExecuted) {
      for (const sec of this.arena.initialAlgorithmSections) {
        if (this.debuggerHook) {
          await executeArenaStatementsAsync(
            this.arena,
            sec.start,
            sec.count,
            valuesByStringId,
            undefined,
            this.debuggerHook,
          );
        } else {
          executeArenaStatements(this.arena, sec.start, sec.count, valuesByStringId);
        }
      }
    }

    // Initialize when-clause wasActive flags, synchronous clocks, and event indicators
    this.initializeStartStateAndClocks(valuesByStringId, startTime, timeId);

    if (solver === "cvode") {
      if (options?.signal?.aborted) throw new Error("Simulation aborted");
      const { loadSundialsWasm, CvodeSolver } = await import("../solvers/sundials-wasm.js");
      const wasmMod = await loadSundialsWasm();
      if (this.dummyDerivatives.size > 0 && this.hasDynamicDummySelector() && steps > 1) {
        const chunkSize = Math.max(1, Math.min(20, Math.ceil(steps / 25)));
        let curStateIds = stateStringIds;
        let curDerivIds = derivStringIds;
        const allT: number[] = [];
        const allY: number[][] = [];
        let terminatedEarly = false;
        let doneSteps = 0;

        const chunkLoopStartMs = Date.now();
        while (doneSteps < steps) {
          if (options?.signal?.aborted) throw new Error("Simulation aborted");
          let chunkOptions = options;
          if (options?.maxWallMs && Number.isFinite(options.maxWallMs) && options.maxWallMs > 0) {
            const remaining = options.maxWallMs - (Date.now() - chunkLoopStartMs);
            if (remaining <= 0) {
              throw new Error(`cvode wall-time limit (${options.maxWallMs}ms)`);
            }
            chunkOptions = { ...options, maxWallMs: remaining };
          }
          const curSteps = Math.min(chunkSize, steps - doneSteps);
          const chunkRes = await runArenaCvodeWasm(
            this.internalHost,
            wasmMod,
            CvodeSolver,
            curSteps,
            step,
            valuesByStringId,
            curStateIds,
            curDerivIds,
            timeId,
            chunkOptions,
          );
          const startIdx = doneSteps === 0 ? 0 : 1;
          for (let i = startIdx; i < chunkRes.t.length; i++) {
            allT.push(chunkRes.t[i]!);
            allY.push(chunkRes.y[i]!);
          }
          if ((chunkRes as { terminatedEarly?: boolean }).terminatedEarly) {
            terminatedEarly = true;
            break;
          }
          doneSteps += curSteps;
          if (doneSteps < steps && this.reselectDummyDerivativesIfNeeded(valuesByStringId)) {
            const refreshed = this.buildDynamicStateIdLists();
            curStateIds = refreshed.stateStringIds;
            curDerivIds = refreshed.derivStringIds;
          }
        }

        return {
          t: allT,
          y: allY,
          terminatedEarly,
          safetyViolations: [],
          intervalIssues: [],
        };
      }
      return runArenaCvodeWasm(
        this.internalHost,
        wasmMod,
        CvodeSolver,
        steps,
        step,
        valuesByStringId,
        stateStringIds,
        derivStringIds,
        timeId,
        options,
      );
    }

    // Adaptive & Quantized-State solvers run synchronously (they're CPU-bound; yielding inside would break solver state)
    if (isAdaptiveArenaSolver(solver)) {
      if (options?.signal?.aborted) throw new Error("Simulation aborted");
      return runArenaAdaptiveSimulation(
        this.internalHost,
        solver,
        steps,
        step,
        valuesByStringId,
        stateStringIds,
        derivStringIds,
        timeId,
        options,
      );
    }

    // Fixed-step with async yielding
    const t_out: number[] = [];
    const y_out: Float64Array[] = [];
    let currentTime = startTime;

    for (let s = 0; s <= steps; s++) {
      if (options?.signal?.aborted) {
        throw new Error("Simulation aborted");
      }

      // Yield to the event loop every 100 steps
      if (s % 100 === 0) {
        await new Promise((resolve) => setTimeout(resolve, 0));
      }

      valuesByStringId[timeId] = currentTime;
      this.evaluateBlocks(valuesByStringId);
      this.evaluateDerivativeEquations(valuesByStringId);
      this.preValuesByStringId.set(valuesByStringId);
      this.executeStateMachines(valuesByStringId);
      this.processWhenClauses(valuesByStringId);
      if (this.fmuMappings.length > 0) this.stepFmuSubsystems(valuesByStringId, currentTime, step);
      this.checkAssertions(valuesByStringId, currentTime);

      // Run regular algorithm sections
      for (const sec of this.arena.algorithmSections) {
        if (this.debuggerHook) {
          await executeArenaStatementsAsync(
            this.arena,
            sec.start,
            sec.count,
            valuesByStringId,
            undefined,
            this.debuggerHook,
          );
        } else {
          executeArenaStatements(this.arena, sec.start, sec.count, valuesByStringId);
        }
      }

      // Record output
      const { ids: outIds, signs: outSigns } = resolveArenaOutputs(
        this.arena,
        options?.outputStringIds ?? stateStringIds,
      );
      const currentState = new Float64Array(outIds.length);
      for (let i = 0; i < outIds.length; i++) {
        const raw = valuesByStringId[outIds[i] ?? -1] ?? 0;
        currentState[i] = outSigns ? raw * outSigns[i]! : raw;
      }
      t_out.push(currentTime);
      y_out.push(currentState);

      if (s === steps) break;

      if (this.dummyDerivatives.size > 0 && this.reselectDummyDerivativesIfNeeded(valuesByStringId)) {
        const refreshed = this.buildDynamicStateIdLists();
        stateStringIds = refreshed.stateStringIds;
        derivStringIds = refreshed.derivStringIds;
        this.evaluateBlocks(valuesByStringId);
        this.evaluateDerivativeEquations(valuesByStringId);
      }

      this.advanceFixedStepWithClocks(
        solver,
        step,
        valuesByStringId,
        stateStringIds,
        derivStringIds,
        timeId,
        currentTime,
      );
      currentTime += step;
    }

    return { t: t_out, y: y_out };
  }

  // ─────────────────────────────────────────────────────────────────────────
  // RHS & Forward-Mode AD Jacobian Evaluation
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Evaluate the RHS (derivatives) of the ODE system at a given point.
   *
   * @param time          Current time
   * @param stateValues   Current state variable values
   * @param controlValues Current control variable values (overrides parameters)
   * @returns Map from state name to derivative value (dx/dt)
   */
  public evaluateRHS(
    time: number,
    stateValues: Map<string, number>,
    controlValues?: Map<string, number>,
  ): Map<string, number> {
    const envSize = Math.max(this.arena.interner.size + 256, 4096);
    const valuesByStringId = new Float64Array(envSize);

    // Load parameters
    for (const [name, val] of this.parameters) {
      valuesByStringId[this.arena.interner.intern(name)] = val;
    }

    // Load states
    for (const [name, val] of stateValues) {
      valuesByStringId[this.arena.interner.intern(name)] = val;
    }

    // Load controls
    if (controlValues) {
      for (const [name, val] of controlValues) {
        valuesByStringId[this.arena.interner.intern(name)] = val;
      }
    }

    const timeId = this.arena.interner.intern("time");
    valuesByStringId[timeId] = time;

    // Evaluate blocks and derivatives
    this.evaluateBlocks(valuesByStringId);
    this.evaluateDerivativeEquations(valuesByStringId);

    const f = new Map<string, number>();
    for (const varIdx of this.stateVars) {
      const name = this.arena.getVarName(varIdx);
      const derId = this.arena.interner.intern(`der(${name})`);
      f.set(name, valuesByStringId[derId] ?? 0);
    }
    return f;
  }

  /**
   * Evaluate the RHS and its Jacobian w.r.t a set of seed variables using forward-mode AD.
   *
   * @param time          Current time
   * @param stateValues   Current state variable values
   * @param controlValues Current control variable values
   * @param seedVars      Variables to compute derivatives with respect to
   * @returns { f: Map<stateName, dx/dt>, J: Map<stateName, Map<seedVar, ∂f/∂seedVar>> }
   */
  public evaluateRHSWithJacobian(
    time: number,
    stateValues: Map<string, number>,
    controlValues?: Map<string, number>,
    seedVars?: string[],
  ): { f: Map<string, number>; J: Map<string, Map<string, number>> } {
    const allSeedVars = seedVars ?? [
      ...Array.from(stateValues.keys()),
      ...(controlValues ? Array.from(controlValues.keys()) : []),
    ];

    // Compute base values using evaluateRHS
    const envSize = Math.max(this.arena.interner.size + 256, 4096);
    const valuesByStringId = new Float64Array(envSize);

    for (const [name, val] of this.parameters) {
      valuesByStringId[this.arena.interner.intern(name)] = val;
    }
    for (const [name, val] of stateValues) {
      valuesByStringId[this.arena.interner.intern(name)] = val;
    }
    if (controlValues) {
      for (const [name, val] of controlValues) {
        valuesByStringId[this.arena.interner.intern(name)] = val;
      }
    }
    const timeId = this.arena.interner.intern("time");
    valuesByStringId[timeId] = time;

    this.evaluateBlocks(valuesByStringId);
    this.evaluateDerivativeEquations(valuesByStringId);

    const f = new Map<string, number>();
    for (const varIdx of this.stateVars) {
      const name = this.arena.getVarName(varIdx);
      const derId = this.arena.interner.intern(`der(${name})`);
      f.set(name, valuesByStringId[derId] ?? 0);
    }

    const J = new Map<string, Map<string, number>>();
    for (const varIdx of this.stateVars) {
      J.set(this.arena.getVarName(varIdx), new Map());
    }

    // Propagate dual numbers for each seed variable
    for (const seedVar of allSeedVars) {
      const dualEnv = new Array<Dual>(envSize);

      // Load all variables into the dual env from our base evaluation
      for (let sid = 0; sid < envSize; sid++) {
        const val = valuesByStringId[sid] ?? 0;
        dualEnv[sid] = Dual.constant(val);
      }

      // Perturb the seed variable with dot = 1.0
      const seedNameId = this.arena.interner.intern(seedVar);
      if (seedNameId < envSize) {
        const val = valuesByStringId[seedNameId] ?? 0;
        dualEnv[seedNameId] = new Dual(val, 1.0);
      }

      // Propagate dual numbers through blocks in execution order
      for (const block of this.executionBlocks) {
        if (block.type === "single") {
          const val = evaluateArenaDualExpression(this.arena, block.exprId, dualEnv);
          if (val !== null) {
            const varNameId = this.arena.getVarNameId(block.varIdx);
            dualEnv[varNameId] = val;
          }
        } else if (block.type === "system") {
          this.propagateSystemBlockDual(block, valuesByStringId, dualEnv);
        }
      }

      // Read sensitivities for each state
      for (const varIdx of this.stateVars) {
        const name = this.arena.getVarName(varIdx);
        const derId = this.arena.interner.intern(`der(${name})`);
        const dualDerVal = dualEnv[derId];
        const sensitivity = dualDerVal ? dualDerVal.dot : 0;
        J.get(name)!.set(seedVar, sensitivity);
      }
    }

    return { f, J };
  }

  /**
   * Propagates forward-mode dual sensitivities through a coupled algebraic system block
   * $F(z, y(s), s) = \text{lhs} - \text{rhs} = 0$ via the Implicit Function Theorem:
   * $$J_{\text{alg}} \dot{z} = -\left.\frac{\partial F}{\partial s}\right|_{\dot{z}=0}$$
   */
  public propagateSystemBlockDual(
    block: Extract<ArenaExecutionBlock, { type: "system" }>,
    valuesByStringId: Float64Array,
    dualEnv: Dual[],
  ): void {
    this.algebraicSolver.propagateSystemBlockDual(block, valuesByStringId, dualEnv);
  }
}

/**
 * Run a complete simulation using the arena-only pipeline.
 *
 * Steps:
 *   1. Build the ArenaSimulator and run `prepare()` (Pantelides, BLT, isolation)
 *   2. Initialize the Float64Array environment with parameters and start values
 *   3. Run the arena init solver (Newton-Raphson + homotopy)
 *   4. Execute the simulation (RK4 or Euler)
 *   5. Transform output into the standard `{ t, y, states }` format
 */
export function simulateArena(arena: DAEBuilder, options?: ArenaSimulateOptions): ArenaSimulationResult {
  return executeArenaSimulation(arena, (dae) => new ArenaSimulator(dae), options);
}

/**
 * Async variant of `simulateArena()` with cooperative yielding and abort support.
 */
export async function simulateArenaAsync(
  arena: DAEBuilder,
  options?: ArenaSimulateOptions,
): Promise<ArenaSimulationResult> {
  return executeArenaSimulationAsync(arena, (dae) => new ArenaSimulator(dae), options);
}
