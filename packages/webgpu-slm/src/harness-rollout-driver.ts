// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/webgpu-slm — Browser Agent Harness Rollout Driver.
 *
 * Coordinates `G` zero-copy `TrajectorySlotView` slots across multi-turn tool-use
 * rollouts (`harness-worker`), O(1) CoW `forkSlot()`, private formal verification
 * (`verifier-worker`), DAPO group advantage normalization + zero-variance filtering,
 * VRAM-resident LoRA gradient accumulation (`zeroLoraGrads()` -> `accumulateGrpoDapoStep()`
 * -> `applyAccumulatedAdamW()`), and `RlvrTraceJson`-compatible turn updates.
 */

import type { GpuResidentQloraEngine } from "./gpu-qlora-engine.js";
import { computeGroupDapoAdvantages, TRAJECTORY_SLOT_STATE, TrajectorySlotView } from "./harness-sab.js";
import {
  type BrowserHarnessConfig,
  createBrowserHarnessWorkerHandler,
  type HarnessForkResponsePayload,
  type HarnessToolCall,
  type HarnessTurnResponsePayload,
  type HarnessWorkerMessageHandler,
  type HarnessWorkerRequest,
  type HarnessWorkerResponse,
  type HarnessWorkspacePayload,
} from "./harness-worker.js";
import {
  createBrowserVerifierWorkerHandler,
  type VerifierCornerEvaluatorFn,
  type VerifierPerturbationCorner,
  type VerifierSubmitResult,
  type VerifierWorkerMessageHandler,
  type VerifierWorkerRequest,
  type VerifierWorkerResponse,
} from "./verifier-worker.js";

export type RlvrActionKind = "edit_file" | "check_diagnostics" | "run_public_sim" | "submit" | (string & {});

export interface RlvrTraceAction {
  kind: RlvrActionKind;
  summary?: string | undefined;
  targetFile?: string | undefined;
  patch?: string | undefined;
  args?: Record<string, unknown> | undefined;
}

export interface RlvrTraceDiagnostic {
  severity: "error" | "warning" | "info" | (string & {});
  code?: string | undefined;
  message: string;
  line?: number | undefined;
  column?: number | undefined;
}

export interface RlvrRewardBreakdown {
  parse: number;
  diagnostics: number;
  stlSimulation: number;
  cadClearance: number;
  gdt: number;
  rewardHackingGuard: number;
  mujocoPhysics?: number | undefined;
  total?: number | undefined;
}

export interface RlvrTurnMetrics {
  parseOk?: boolean | undefined;
  errorCount?: number | undefined;
  warningCount?: number | undefined;
  stlRobustness?: number | undefined;
  settlingTimeSec?: number | undefined;
  overshootPct?: number | undefined;
  cadMinClearanceMm?: number | undefined;
  gdtFeasible?: boolean | undefined;
  gdtVolumeRetention?: number | undefined;
  minKeepOutClearanceM?: number | undefined;
  peakContactForceN?: number | undefined;
  peakTorqueNm?: number | undefined;
  spaceAnchorId?: string | undefined;
  elapsedMs?: number | undefined;
  [key: string]: number | boolean | string | undefined;
}

export interface RlvrTraceTurn {
  stepIndex: number;
  action: RlvrTraceAction;
  reward: number;
  terminated: boolean;
  diagnostics: RlvrTraceDiagnostic[];
  codeSnapshot: string;
  rewardBreakdown: RlvrRewardBreakdown;
  metrics: RlvrTurnMetrics;
  rewardHackingReasons: string[];
  timestamp?: string | undefined;
  observationSummary?: string | undefined;
}

export interface RlvrTraceJson {
  traceId: string;
  envId: string;
  dialect: string;
  documentUri?: string | undefined;
  modelId?: string | undefined;
  totalReward: number;
  passed: boolean;
  terminationReason?: string | undefined;
  turns: RlvrTraceTurn[];
}

export type HarnessTransportFn = (req: HarnessWorkerRequest) => Promise<HarnessWorkerResponse>;
export type VerifierTransportFn = (req: VerifierWorkerRequest) => Promise<VerifierWorkerResponse>;

export interface BrowserHarnessRolloutDriverOptions {
  groupSize: number;
  maxSeqLen: number;
  engine: GpuResidentQloraEngine;
  harnessConfig?: BrowserHarnessConfig | undefined;
  harnessTransport?: HarnessTransportFn | undefined;
  verifierTransport?: VerifierTransportFn | undefined;
  clipLow?: number | undefined;
  clipHigh?: number | undefined;
  klBeta?: number | undefined;
  zeroVarianceEps?: number | undefined;
  prmShapingWeight?: number | undefined;
  preferShared?: boolean | undefined;
  onTurnUpdate?: ((trace: RlvrTraceJson, slotId: number) => void) | undefined;
}

export interface RolloutPolicyStepContext {
  slotId: number;
  turnIndex: number;
  prompt: string;
  lastTurnResult: HarnessTurnResponsePayload | null;
  compactedSummary: string | null;
  maxTurns: number;
}

export interface RolloutPolicyStepOutput {
  tokenIds: Int32Array | readonly number[];
  logprobs: Float32Array | readonly number[];
  toolCalls?: readonly HarnessToolCall[] | undefined;
  done?: boolean | undefined;
  prmStepDelta?: number | undefined;
}

export type RolloutPolicyStepFn = (ctx: RolloutPolicyStepContext) => Promise<RolloutPolicyStepOutput>;

export interface GroupRolloutEpisodeInput {
  envId: string;
  dialect?: string | undefined;
  version?: string | undefined;
  seed?: number | undefined;
  modelId?: string | undefined;
  documentUri?: string | undefined;
  prompt: string;
  promptTokenIds: Int32Array | readonly number[];
  publicFiles: Record<string, string>;
  hiddenFiles: Record<string, string>;
  corners?: readonly VerifierPerturbationCorner[] | undefined;
  skills?: Record<string, string> | undefined;
  requiredSymbols?: readonly string[] | undefined;
  cornerEvaluator?: VerifierCornerEvaluatorFn | undefined;
  policyStep: RolloutPolicyStepFn;
  lrScale?: number | undefined;
  onTurnUpdate?: ((trace: RlvrTraceJson, slotId: number) => void) | undefined;
}

export interface GroupRolloutTrainResult {
  envId: string;
  groupSize: number;
  skippedZeroVariance: boolean;
  meanReward: number;
  stdReward: number;
  advantages: number[];
  adamStep: number | null;
  meanLoss: number;
  gpuDispatches: number;
  slotVerifications: VerifierSubmitResult[];
  traces: RlvrTraceJson[];
}

function createInProcessHarnessTransport(): HarnessTransportFn {
  const pending = new Map<string, (res: HarnessWorkerResponse) => void>();
  const handler: HarnessWorkerMessageHandler = createBrowserHarnessWorkerHandler((msg) => {
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  return async (req: HarnessWorkerRequest): Promise<HarnessWorkerResponse> => {
    return new Promise<HarnessWorkerResponse>((resolve, reject) => {
      pending.set(req.id, resolve);
      void handler(req).catch((err) => {
        pending.delete(req.id);
        reject(err);
      });
    });
  };
}

function createInProcessVerifierTransport(): VerifierTransportFn {
  const pending = new Map<string, (res: VerifierWorkerResponse) => void>();
  const handler: VerifierWorkerMessageHandler = createBrowserVerifierWorkerHandler((msg) => {
    const resolve = pending.get(msg.id);
    if (resolve) {
      pending.delete(msg.id);
      resolve(msg);
    }
  });
  return async (req: VerifierWorkerRequest): Promise<VerifierWorkerResponse> => {
    return new Promise<VerifierWorkerResponse>((resolve, reject) => {
      pending.set(req.id, resolve);
      void handler(req).catch((err) => {
        pending.delete(req.id);
        reject(err);
      });
    });
  };
}

function pickPrimaryCodeSnapshot(files: Record<string, string>, targetFile?: string): string {
  if (targetFile && files[targetFile] !== undefined) {
    return files[targetFile]!;
  }
  const keys = Object.keys(files).sort();
  if (keys.length === 0) return "";
  const moKey = keys.find((k) => k.endsWith(".mo") || k.endsWith(".scad") || k.endsWith(".sysml"));
  return files[moKey ?? keys[0]!] ?? "";
}

function emptyRewardBreakdown(reward = 0): RlvrRewardBreakdown {
  return {
    parse: 0,
    diagnostics: 0,
    stlSimulation: 0,
    cadClearance: 0,
    gdt: 0,
    rewardHackingGuard: 0,
    total: reward,
  };
}

function buildVerifyRewardBreakdown(res: VerifierSubmitResult): RlvrRewardBreakdown {
  const gateByName = new Map(res.gateResults.map((g) => [g.gate, g.score]));
  return {
    parse: gateByName.get("gate1_glr_syntax") ?? 0,
    diagnostics: gateByName.get("gate2_qudv_units") ?? 0,
    stlSimulation: gateByName.get("gate4_dae_balance") ?? 0,
    cadClearance: gateByName.get("gate3_smt_feasibility") ?? 0,
    gdt: gateByName.get("gate3_smt_feasibility") ?? 0,
    rewardHackingGuard: res.passed ? 1 : 0,
    total: res.reward,
  };
}

/**
 * Coordinates `G` `TrajectorySlotView` slots across multi-turn agent tool rollouts,
 * isolated private verification, DAPO advantage normalization, and VRAM LoRA updates.
 */
export class BrowserHarnessRolloutDriver {
  public readonly groupSize: number;
  public readonly maxSeqLen: number;

  private readonly engine: GpuResidentQloraEngine;
  private readonly harnessConfig: BrowserHarnessConfig;
  private readonly sendHarness: HarnessTransportFn;
  private readonly sendVerifier: VerifierTransportFn;
  private readonly clipLow: number;
  private readonly clipHigh: number;
  private readonly klBeta: number;
  private readonly zeroVarianceEps: number;
  private readonly prmShapingWeight: number;
  private readonly onTurnUpdate?: ((trace: RlvrTraceJson, slotId: number) => void) | undefined;

  private readonly slots: TrajectorySlotView[];
  private readonly traces: RlvrTraceJson[];
  private readonly stepDeltas: number[][];
  private reqSeq = 0;

  constructor(options: BrowserHarnessRolloutDriverOptions) {
    const groupSize = Math.max(1, Math.floor(options.groupSize));
    const maxSeqLen = Math.max(2, Math.floor(options.maxSeqLen));
    this.groupSize = groupSize;
    this.maxSeqLen = maxSeqLen;
    this.engine = options.engine;
    this.harnessConfig = options.harnessConfig ?? {};
    this.sendHarness = options.harnessTransport ?? createInProcessHarnessTransport();
    this.sendVerifier = options.verifierTransport ?? createInProcessVerifierTransport();
    this.clipLow = options.clipLow ?? 0.2;
    this.clipHigh = options.clipHigh ?? 0.28;
    this.klBeta = options.klBeta ?? 0.04;
    this.zeroVarianceEps = options.zeroVarianceEps ?? 1e-6;
    this.prmShapingWeight = options.prmShapingWeight ?? 0;
    this.onTurnUpdate = options.onTurnUpdate;

    const slotBytes = TrajectorySlotView.byteLengthForCapacity(maxSeqLen);
    const totalBytes = slotBytes * groupSize;
    const useShared = (options.preferShared ?? true) && typeof SharedArrayBuffer !== "undefined";
    const backing: ArrayBufferLike = useShared ? new SharedArrayBuffer(totalBytes) : new ArrayBuffer(totalBytes);

    this.slots = [];
    this.traces = [];
    this.stepDeltas = [];
    for (let i = 0; i < groupSize; i++) {
      this.slots.push(
        new TrajectorySlotView({
          slotId: i,
          maxSeqLen,
          buffer: backing,
          byteOffset: i * slotBytes,
        }),
      );
      this.traces.push({
        traceId: `trace-slot-${i}`,
        envId: this.harnessConfig.envId ?? "default-env",
        dialect: this.harnessConfig.dialect ?? "modelica",
        totalReward: 0,
        passed: false,
        turns: [],
      });
      this.stepDeltas.push([]);
    }
  }

  private nextReqId(prefix: string): string {
    this.reqSeq += 1;
    return `${prefix}-${this.reqSeq}`;
  }

  private async callHarness<T>(req: HarnessWorkerRequest): Promise<T> {
    const res = await this.sendHarness(req);
    if (res.type === "error") {
      throw new Error(res.error ?? `Harness worker error on '${req.type}'.`);
    }
    return res.result as T;
  }

  private async callVerifier<T>(req: VerifierWorkerRequest): Promise<T> {
    const res = await this.sendVerifier(req);
    if (res.type === "error") {
      throw new Error(res.error ?? `Verifier worker error on '${req.type}'.`);
    }
    return res.result as T;
  }

  public getSlots(): readonly TrajectorySlotView[] {
    return this.slots;
  }

  public getSlot(slotId: number): TrajectorySlotView {
    const slot = this.slots[slotId];
    if (!slot) {
      throw new Error(`Invalid slotId ${slotId} (groupSize=${this.groupSize}).`);
    }
    return slot;
  }

  public getTraces(): readonly RlvrTraceJson[] {
    return this.traces;
  }

  /**
   * Retrieves the current materialized public workspace and diff for `slotId`.
   */
  public async getSlotWorkspace(slotId: number): Promise<HarnessWorkspacePayload> {
    this.getSlot(slotId);
    return this.callHarness<HarnessWorkspacePayload>({
      id: this.nextReqId("ws-get"),
      type: "get_workspace",
      slotId,
    });
  }

  /**
   * Performs an O(1) CoW fork of `srcSlotId` into `dstSlotId` across both
   * `TrajectorySlotView` and `harness-worker` workspace state.
   */
  public async forkSlot(
    srcSlotId: number,
    dstSlotId: number,
    editedFile?: { path: string; content: string },
  ): Promise<HarnessForkResponsePayload> {
    const src = this.getSlot(srcSlotId);
    const dst = this.getSlot(dstSlotId);
    dst.cloneFrom(src);
    this.stepDeltas[dstSlotId] = [...(this.stepDeltas[srcSlotId] ?? [])];

    const srcTrace = this.traces[srcSlotId]!;
    this.traces[dstSlotId] = {
      ...srcTrace,
      traceId: `${srcTrace.envId}-slot-${dstSlotId}-fork`,
      turns: srcTrace.turns.map((t) => ({
        ...t,
        action: { ...t.action },
        diagnostics: t.diagnostics.map((d) => ({ ...d })),
        rewardBreakdown: { ...t.rewardBreakdown },
        metrics: { ...t.metrics },
        rewardHackingReasons: [...t.rewardHackingReasons],
      })),
    };

    return this.callHarness<HarnessForkResponsePayload>({
      id: this.nextReqId("fork"),
      type: "fork_slot",
      srcSlotId,
      dstSlotId,
      ...(editedFile !== undefined ? { editedFile } : {}),
    });
  }

  /**
   * Executes one complete group rollout (`G` multi-turn episodes), private
   * nominal+corner verification, DAPO advantage normalization, and VRAM LoRA update.
   */
  public async runGroupRolloutAndTrain(input: GroupRolloutEpisodeInput): Promise<GroupRolloutTrainResult> {
    const dialect = input.dialect ?? this.harnessConfig.dialect ?? "modelica";
    const maxTurns = Math.max(1, this.harnessConfig.maxTurns ?? 8);
    const turnCallback = input.onTurnUpdate ?? this.onTurnUpdate;

    // 1. Register hiddenFiles + perturbation corners strictly with private verifier-worker
    await this.callVerifier({
      id: this.nextReqId("reg"),
      type: "register_episode",
      envId: input.envId,
      dialect,
      ...(input.version !== undefined ? { version: input.version } : {}),
      ...(input.seed !== undefined ? { seed: input.seed } : {}),
      prompt: input.prompt,
      hiddenFiles: input.hiddenFiles,
      ...(input.corners !== undefined ? { corners: input.corners } : {}),
      ...(input.requiredSymbols !== undefined ? { requiredSymbols: input.requiredSymbols } : {}),
      ...(input.cornerEvaluator !== undefined ? { cornerEvaluator: input.cornerEvaluator } : {}),
    });

    // 2. Initialize all G TrajectorySlotViews and public-only harness-worker slots
    const promptZeroLogp = new Float32Array(input.promptTokenIds.length);
    const promptZeroMask = new Uint8Array(input.promptTokenIds.length);

    const slotConfig: BrowserHarnessConfig = {
      ...this.harnessConfig,
      envId: input.envId,
      dialect,
    };

    for (let i = 0; i < this.groupSize; i++) {
      const slot = this.slots[i]!;
      slot.reset();
      slot.appendTokens(input.promptTokenIds, promptZeroLogp, promptZeroMask);
      slot.state = TRAJECTORY_SLOT_STATE.DECODING;
      this.stepDeltas[i] = [];

      this.traces[i] = {
        traceId: `${input.envId}-slot-${i}`,
        envId: input.envId,
        dialect,
        ...(input.documentUri !== undefined ? { documentUri: input.documentUri } : {}),
        ...(input.modelId !== undefined ? { modelId: input.modelId } : {}),
        totalReward: 0,
        passed: false,
        turns: [],
      };

      await this.callHarness({
        id: this.nextReqId("ep-start"),
        type: "episode_start",
        slotId: i,
        config: slotConfig,
        publicFiles: input.publicFiles,
        ...(input.skills !== undefined ? { skills: input.skills } : {}),
        initialPrompt: input.prompt,
      });
    }

    // 3. Multi-turn rollouts across all G slots
    const submittedDiffs = new Array<Record<string, string> | undefined>(this.groupSize).fill(undefined);

    for (let i = 0; i < this.groupSize; i++) {
      const slot = this.slots[i]!;
      const trace = this.traces[i]!;
      let lastTurnResult: HarnessTurnResponsePayload | null = null;
      let compactedSummary: string | null = null;

      for (let turnIdx = 0; turnIdx < maxTurns; turnIdx++) {
        const stepOut = await input.policyStep({
          slotId: i,
          turnIndex: turnIdx,
          prompt: input.prompt,
          lastTurnResult,
          compactedSummary,
          maxTurns,
        });

        const genCount = Math.min(stepOut.tokenIds.length, stepOut.logprobs.length);
        if (genCount > 0) {
          const genMask = new Uint8Array(genCount).fill(1);
          slot.appendTokens(stepOut.tokenIds, stepOut.logprobs, genMask);
        }
        slot.turnCount += 1;

        if (stepOut.prmStepDelta !== undefined) {
          this.stepDeltas[i]!.push(stepOut.prmStepDelta);
        }

        if (stepOut.toolCalls && stepOut.toolCalls.length > 0) {
          slot.state = TRAJECTORY_SLOT_STATE.AWAITING_TOOL;
          const turnRes = await this.callHarness<HarnessTurnResponsePayload>({
            id: this.nextReqId("tools"),
            type: "tool_calls",
            slotId: i,
            calls: stepOut.toolCalls,
          });
          lastTurnResult = turnRes;
          if (turnRes.compacted && turnRes.compactedSummary) {
            compactedSummary = turnRes.compactedSummary;
          }

          let codeSnapshot = "";
          if (turnRes.publicSnapshot) {
            codeSnapshot = pickPrimaryCodeSnapshot(turnRes.publicSnapshot);
          } else {
            const ws = await this.callHarness<HarnessWorkspacePayload>({
              id: this.nextReqId("ws"),
              type: "get_workspace",
              slotId: i,
            });
            const targetFile =
              typeof stepOut.toolCalls[0]?.args?.["path"] === "string"
                ? (stepOut.toolCalls[0].args["path"] as string)
                : undefined;
            codeSnapshot = pickPrimaryCodeSnapshot(ws.files, targetFile);
          }

          const firstCall = stepOut.toolCalls[0]!;
          const diags: RlvrTraceDiagnostic[] = turnRes.diagnostics.map((d) => ({
            severity: d.severity,
            ...(d.code !== undefined ? { code: d.code } : {}),
            message: d.message,
          }));
          const turnRecord: RlvrTraceTurn = {
            stepIndex: turnIdx,
            action: {
              kind: firstCall.tool,
              summary: turnRes.results.map((r) => `${r.tool}:${r.ok ? "ok" : "err"}`).join(", "),
              ...(typeof firstCall.args["path"] === "string" ? { targetFile: firstCall.args["path"] } : {}),
              args: firstCall.args,
            },
            reward: 0,
            terminated: turnRes.submitted || Boolean(stepOut.done),
            diagnostics: diags,
            codeSnapshot,
            rewardBreakdown: emptyRewardBreakdown(0),
            metrics: {
              parseOk: diags.every((d) => d.severity !== "error"),
              errorCount: diags.filter((d) => d.severity === "error").length,
              warningCount: diags.filter((d) => d.severity === "warning").length,
            },
            rewardHackingReasons: [],
            timestamp: new Date().toISOString(),
            observationSummary: turnRes.results.map((r) => r.output).join("\n"),
          };
          trace.turns.push(turnRecord);
          turnCallback?.(trace, i);

          if (turnRes.submitted) {
            submittedDiffs[i] = turnRes.workspaceDiff ?? {};
            break;
          }
          slot.state = TRAJECTORY_SLOT_STATE.DECODING;
        } else {
          const ws = await this.callHarness<HarnessWorkspacePayload>({
            id: this.nextReqId("ws"),
            type: "get_workspace",
            slotId: i,
          });
          const turnRecord: RlvrTraceTurn = {
            stepIndex: turnIdx,
            action: { kind: "generate", summary: "policy decode step" },
            reward: 0,
            terminated: Boolean(stepOut.done),
            diagnostics: [],
            codeSnapshot: pickPrimaryCodeSnapshot(ws.files),
            rewardBreakdown: emptyRewardBreakdown(0),
            metrics: {},
            rewardHackingReasons: [],
            timestamp: new Date().toISOString(),
          };
          trace.turns.push(turnRecord);
          turnCallback?.(trace, i);
        }

        if (stepOut.done) {
          break;
        }
      }
    }

    // 4. Verify all G slots against private verifier-worker
    const slotVerifications: VerifierSubmitResult[] = [];
    for (let i = 0; i < this.groupSize; i++) {
      const slot = this.slots[i]!;
      slot.state = TRAJECTORY_SLOT_STATE.VERIFYING;

      let diff = submittedDiffs[i];
      if (!diff) {
        const ws = await this.callHarness<HarnessWorkspacePayload>({
          id: this.nextReqId("ws-final"),
          type: "get_workspace",
          slotId: i,
        });
        diff = ws.workspaceDiff;
      }

      const verifyRes = await this.callVerifier<VerifierSubmitResult>({
        id: this.nextReqId("verify"),
        type: "verify_submit",
        slotId: i,
        envId: input.envId,
        ...(input.seed !== undefined ? { seed: input.seed + i } : {}),
        prompt: input.prompt,
        workspaceDiff: diff,
        publicFiles: input.publicFiles,
      });

      slot.terminalReward = verifyRes.reward;
      slot.state = TRAJECTORY_SLOT_STATE.READY_FOR_TRAIN;
      slotVerifications.push(verifyRes);

      const trace = this.traces[i]!;
      trace.totalReward = verifyRes.reward;
      trace.passed = verifyRes.passed;
      trace.terminationReason = verifyRes.passed ? "passed" : "failed";

      const lastTurn = trace.turns[trace.turns.length - 1];
      if (lastTurn) {
        lastTurn.reward = verifyRes.reward;
        lastTurn.terminated = true;
        lastTurn.rewardBreakdown = buildVerifyRewardBreakdown(verifyRes);
        lastTurn.diagnostics = verifyRes.diagnostics.map((m) => ({
          severity: verifyRes.passed ? "info" : "error",
          message: m,
        }));
      }
      turnCallback?.(trace, i);
    }

    // 5. Compute DAPO group advantages (with zero-variance filtering)
    const dapo = computeGroupDapoAdvantages(this.slots, {
      zeroVarianceEps: this.zeroVarianceEps,
      prmShapingWeight: this.prmShapingWeight,
      stepDeltas: this.stepDeltas,
    });

    let adamStep: number | null = null;
    let totalLoss = 0;
    let accumulatedCount = 0;

    // 6. VRAM-resident gradient accumulation + single group AdamW update
    if (!dapo.skippedZeroVariance) {
      const trainableSlots: {
        tok: Int32Array;
        tgt: Int32Array;
        mask: Uint8Array;
        logp: Float32Array;
        adv: Float32Array;
      }[] = [];

      const maxEngineSeq = this.engine.config.seqLen;
      for (let i = 0; i < this.groupSize; i++) {
        const slot = this.slots[i]!;
        const count = slot.tokenCount;
        if (count < 2) continue;

        const seqLen = Math.min(maxEngineSeq, count - 1);
        const tok = new Int32Array(seqLen);
        const tgt = new Int32Array(seqLen);
        const mask = new Uint8Array(seqLen);
        const logp = new Float32Array(seqLen);
        const adv = new Float32Array(seqLen);

        let active = 0;
        for (let t = 0; t < seqLen; t++) {
          tok[t] = slot.tokenIds[t]!;
          tgt[t] = slot.tokenIds[t + 1]!;
          const m = slot.lossMask[t + 1] ?? 0;
          mask[t] = m;
          logp[t] = slot.behaviorLogprobs[t + 1] ?? 0;
          adv[t] = slot.tokenAdvantages[t + 1] ?? 0;
          if (m > 0) active += 1;
        }
        if (active > 0) {
          trainableSlots.push({ tok, tgt, mask, logp, adv });
        }
      }

      if (trainableSlots.length > 0) {
        this.engine.zeroLoraGrads();
        const gradAccumScale = 1.0 / trainableSlots.length;

        for (let i = 0; i < trainableSlots.length; i++) {
          const item = trainableSlots[i]!;
          const stepRes = await this.engine.accumulateGrpoDapoStep({
            tokenIds: item.tok,
            targetIds: item.tgt,
            lossMask: item.mask,
            behaviorLogprobs: item.logp,
            refLogprobs: item.logp,
            tokenAdvantages: item.adv,
            clipLow: this.clipLow,
            clipHigh: this.clipHigh,
            klBeta: this.klBeta,
            gradAccumScale,
          });
          totalLoss += stepRes.loss;
          accumulatedCount += 1;
        }

        const optRes = await this.engine.applyAccumulatedAdamW(input.lrScale);
        adamStep = optRes.step;
      }
    }

    const gpuDispatches = this.engine.getVramStats().gpuDispatches;
    return {
      envId: input.envId,
      groupSize: this.groupSize,
      skippedZeroVariance: dapo.skippedZeroVariance,
      meanReward: dapo.meanReward,
      stdReward: dapo.stdReward,
      advantages: dapo.advantages,
      adamStep,
      meanLoss: accumulatedCount > 0 ? totalLoss / accumulatedCount : 0,
      gpuDispatches,
      slotVerifications,
      traces: this.traces.map((t) => ({ ...t, turns: [...t.turns] })),
    };
  }
}
