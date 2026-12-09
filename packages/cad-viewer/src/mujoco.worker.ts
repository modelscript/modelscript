// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dedicated Web Worker for non-blocking browser-local MuJoCo-WASM rollouts,
 * in-browser ARS ReLU policy training, and closed-loop CROWN/STL/Modelica verification.
 */

import type { Verification3DOverlayPayload } from "@modelscript/cad";
import type { DenseReluLayer } from "@modelscript/formal";
import {
  createArm6DofPolicyController,
  createUntrainedArm6DofController,
  registerMujocoWasmLoader,
  runMujocoRollout,
  trainMujocoReluPolicy,
  verifyArm6DofClosedLoop,
  type Arm6DofContractThresholds,
  type Arm6DofVerificationResult,
  type GhostPoseSample,
  type MujocoDomainRandomization,
  type MujocoRolloutConfig,
  type MujocoRolloutResult,
  type MujocoWasmModule,
  type PolicyTrainOptions,
  type PolicyTrainStepMetric,
  type TrainedArmPolicyBundle,
} from "@modelscript/simulate";
import { buildMujocoGhostSamples, toMujocoVerification3DOverlay, type MujocoGhostCornerInput } from "./mujoco-animator";

export type MujocoWasmLoadStatus = "downloading" | "initializing" | "ready" | "fallback" | "worker_failed";

export interface MujocoArm6DofPolicySpec {
  mode: "untrained" | "trained";
  reluLayers?: DenseReluLayer[] | undefined;
  enableCbfShield?: boolean | undefined;
  goalPos?: readonly [number, number, number] | undefined;
  keepOutMin?: readonly [number, number, number] | undefined;
  keepOutMax?: readonly [number, number, number] | undefined;
  minClearanceM?: number | undefined;
}

export function resolveRolloutConfigWithPolicySpec(
  config: MujocoRolloutConfig,
  policySpec?: MujocoArm6DofPolicySpec,
): MujocoRolloutConfig {
  if (!policySpec) return config;
  const callback =
    policySpec.mode === "trained" && policySpec.reluLayers && policySpec.reluLayers.length > 0
      ? createArm6DofPolicyController(policySpec.reluLayers, {
          samplePeriod: 0.02,
          enableCbfShield: policySpec.enableCbfShield,
          goalPos: policySpec.goalPos,
          keepOutMin: policySpec.keepOutMin,
          keepOutMax: policySpec.keepOutMax,
          minClearanceM: policySpec.minClearanceM,
        })
      : createUntrainedArm6DofController({
          samplePeriod: 0.02,
          enableCbfShield: policySpec.enableCbfShield,
          goalPos: policySpec.goalPos,
          keepOutMin: policySpec.keepOutMin,
          keepOutMax: policySpec.keepOutMax,
          minClearanceM: policySpec.minClearanceM,
        });
  return {
    ...config,
    controller: callback,
  };
}

export interface MujocoWorkerCornerSpec {
  id: string;
  randomization?: MujocoDomainRandomization | undefined;
}

export type MujocoWorkerRequest =
  | {
      id: string;
      type: "run_rollout";
      config: MujocoRolloutConfig;
      policySpec?: MujocoArm6DofPolicySpec | undefined;
      corners?: MujocoWorkerCornerSpec[] | undefined;
      mujocoWasmUrl?: string | undefined;
    }
  | {
      id: string;
      type: "train_policy";
      options?: PolicyTrainOptions | undefined;
      mujocoWasmUrl?: string | undefined;
    }
  | {
      id: string;
      type: "verify_policy";
      reluLayers: DenseReluLayer[];
      enableFault?: boolean | undefined;
      enableCbfShield?: boolean | undefined;
      backend?: "auto" | "wasm" | "analytic" | undefined;
      mjcfXml?: string | undefined;
      goalPos?: readonly [number, number, number] | undefined;
      keepOutMin?: readonly [number, number, number] | undefined;
      keepOutMax?: readonly [number, number, number] | undefined;
      thresholds?: Partial<Arm6DofContractThresholds> | undefined;
      mujocoWasmUrl?: string | undefined;
    }
  | {
      id: string;
      type: "poke_wrench";
      config: MujocoRolloutConfig;
      policySpec?: MujocoArm6DofPolicySpec | undefined;
      forkTimeSec: number;
      bodyName: string;
      force: [number, number, number];
      torque?: [number, number, number] | undefined;
      wrenchDurationSec?: number | undefined;
      mujocoWasmUrl?: string | undefined;
    }
  | {
      id: string;
      type: "cancel";
      targetId: string;
    };

export type MujocoWorkerResponse =
  | {
      id: string;
      type: "wasm_status";
      ok: true;
      status: MujocoWasmLoadStatus;
    }
  | {
      id: string;
      type: "run_rollout";
      ok: true;
      result: MujocoRolloutResult;
      overlay: Verification3DOverlayPayload;
      cornerResults: Array<{ id: string; result: MujocoRolloutResult }>;
    }
  | {
      id: string;
      type: "train_progress";
      ok: true;
      metric: PolicyTrainStepMetric;
    }
  | {
      id: string;
      type: "train_done";
      ok: true;
      bundle: TrainedArmPolicyBundle;
    }
  | {
      id: string;
      type: "verify_done";
      ok: true;
      verification: Arm6DofVerificationResult;
      ghostSamples: GhostPoseSample[];
    }
  | {
      id: string;
      type: "poke_done";
      ok: true;
      nominal: MujocoRolloutResult;
      forked: MujocoRolloutResult;
      overlay: Verification3DOverlayPayload;
      ghostSamples: GhostPoseSample[];
    }
  | {
      id: string;
      type: "error";
      ok: false;
      error: string;
    };

let registeredWorkerWasmUrl: string | null = null;
let cachedWorkerWasmPromise: Promise<MujocoWasmModule> | null = null;
let workerWasmReady = false;
let activeWasmReqId: string | null = null;
const activeAbortControllers = new Map<string, AbortController>();

function createWorkerAbortError(message = "MuJoCo worker request aborted"): Error {
  const err = new Error(message);
  err.name = "AbortError";
  return err;
}

function throwIfWorkerAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw signal.reason instanceof Error ? signal.reason : createWorkerAbortError();
  }
}

function postWasmStatus(status: MujocoWasmLoadStatus, reqIdOverride?: string): void {
  const id = reqIdOverride ?? activeWasmReqId;
  if (!id) return;
  const msg: MujocoWorkerResponse = { id, type: "wasm_status", ok: true, status };
  self.postMessage(msg);
}

function ensureWorkerMujocoWasmUrl(reqId: string, url?: string): void {
  activeWasmReqId = reqId;
  if (!url) return;
  if (registeredWorkerWasmUrl === url) {
    if (workerWasmReady) postWasmStatus("ready", reqId);
    return;
  }
  registeredWorkerWasmUrl = url;
  cachedWorkerWasmPromise = null;
  workerWasmReady = false;
  registerMujocoWasmLoader(async () => {
    if (!cachedWorkerWasmPromise) {
      cachedWorkerWasmPromise = (async () => {
        postWasmStatus("downloading");
        try {
          const mod = (await import(/* @vite-ignore */ url)) as {
            default?: () => Promise<MujocoWasmModule>;
          } & Partial<MujocoWasmModule>;
          postWasmStatus("initializing");
          const loaded = typeof mod.default === "function" ? await mod.default() : (mod as MujocoWasmModule);
          workerWasmReady = true;
          postWasmStatus("ready");
          return loaded;
        } catch (err) {
          cachedWorkerWasmPromise = null;
          registeredWorkerWasmUrl = null;
          workerWasmReady = false;
          postWasmStatus("fallback");
          throw err;
        }
      })();
    }
    return cachedWorkerWasmPromise;
  });
}

if (typeof self !== "undefined" && typeof self.postMessage === "function") {
  self.onmessage = async (ev: MessageEvent<MujocoWorkerRequest>) => {
    const req = ev.data;
    if (!req) return;
    if (req.type === "cancel") {
      const ctrl = activeAbortControllers.get(req.targetId);
      if (ctrl) {
        ctrl.abort(createWorkerAbortError("MuJoCo worker request cancelled"));
        activeAbortControllers.delete(req.targetId);
      }
      return;
    }

    activeWasmReqId = req.id;
    const abortController = new AbortController();
    activeAbortControllers.set(req.id, abortController);
    const { signal } = abortController;

    try {
      throwIfWorkerAborted(signal);
      ensureWorkerMujocoWasmUrl(req.id, req.mujocoWasmUrl);

      if (req.type === "run_rollout") {
        const result = await runMujocoRollout(resolveRolloutConfigWithPolicySpec(req.config, req.policySpec));
        throwIfWorkerAborted(signal);
        const cornerResults: Array<{ id: string; result: MujocoRolloutResult }> = [];
        const ghostInputs: MujocoGhostCornerInput[] = [];

        for (const corner of req.corners ?? []) {
          throwIfWorkerAborted(signal);
          const cornerCfg = resolveRolloutConfigWithPolicySpec(req.config, req.policySpec);
          const cRes = await runMujocoRollout({
            ...cornerCfg,
            randomization: {
              ...cornerCfg.randomization,
              ...corner.randomization,
            },
          });
          throwIfWorkerAborted(signal);
          cornerResults.push({ id: corner.id, result: cRes });
          ghostInputs.push({
            label: corner.id,
            rollout: cRes,
            isCounterexample: cRes.clearanceHistory.some((c) => c.isViolation),
          });
        }

        const overlay = toMujocoVerification3DOverlay(result, req.config.spaceAnchor, ghostInputs);
        const response: MujocoWorkerResponse = {
          id: req.id,
          type: "run_rollout",
          ok: true,
          result,
          overlay,
          cornerResults,
        };
        self.postMessage(response);
        return;
      }

      if (req.type === "train_policy") {
        const trainOptions: PolicyTrainOptions & { signal?: AbortSignal } = {
          ...(req.options ?? {}),
          signal,
          onProgress: (metric) => {
            throwIfWorkerAborted(signal);
            const prog: MujocoWorkerResponse = {
              id: req.id,
              type: "train_progress",
              ok: true,
              metric,
            };
            self.postMessage(prog);
          },
        };
        const bundle = await trainMujocoReluPolicy(trainOptions);
        throwIfWorkerAborted(signal);
        const done: MujocoWorkerResponse = {
          id: req.id,
          type: "train_done",
          ok: true,
          bundle,
        };
        self.postMessage(done);
        return;
      }

      if (req.type === "verify_policy") {
        const verification = await verifyArm6DofClosedLoop({
          reluLayers: req.reluLayers,
          enableFault: req.enableFault,
          enableCbfShield: req.enableCbfShield,
          backend: req.backend,
          mjcfXml: req.mjcfXml,
          goalPos: req.goalPos,
          keepOutMin: req.keepOutMin,
          keepOutMax: req.keepOutMax,
          thresholds: req.thresholds,
        });
        throwIfWorkerAborted(signal);
        const ghostInputs: MujocoGhostCornerInput[] = verification.corners.map((c) => ({
          label: c.label,
          rollout: c.rollout,
          isCounterexample: !c.isSafe,
        }));
        const ghostSamples = buildMujocoGhostSamples(ghostInputs);
        const done: MujocoWorkerResponse = {
          id: req.id,
          type: "verify_done",
          ok: true,
          verification,
          ghostSamples,
        };
        self.postMessage(done);
        return;
      }

      if (req.type === "poke_wrench") {
        const duration = req.wrenchDurationSec ?? 0.25;
        const cornerId = `poke_${req.bodyName}_${Math.round(req.forkTimeSec * 1000)}ms`;
        const nominal = await runMujocoRollout(resolveRolloutConfigWithPolicySpec(req.config, req.policySpec));
        throwIfWorkerAborted(signal);
        const forkedCfg = resolveRolloutConfigWithPolicySpec(req.config, req.policySpec);
        const forked = await runMujocoRollout({
          ...forkedCfg,
          externalWrenches: [
            ...(forkedCfg.externalWrenches ?? []),
            {
              bodyName: req.bodyName,
              startSec: req.forkTimeSec,
              endSec: req.forkTimeSec + duration,
              force: req.force,
              ...(req.torque ? { torque: req.torque } : {}),
            },
          ],
        });
        throwIfWorkerAborted(signal);
        const cornerInputs: MujocoGhostCornerInput[] = [
          {
            label: cornerId,
            paramValues: { pushForceX: req.force[0], pushForceY: req.force[1], pushForceZ: req.force[2] },
            isCounterexample: forked.clearanceHistory.some((c) => c.isViolation),
            rollout: forked,
          },
        ];
        // Anchor overlay on forked rollout (with nominal as reference) so 3D clearance & flowpipe reflect the push!
        const overlay = toMujocoVerification3DOverlay(forked, req.config.spaceAnchor, [
          { label: "nominal", rollout: nominal },
        ]);
        const ghostSamples = buildMujocoGhostSamples([{ label: "nominal", rollout: nominal }, ...cornerInputs]);
        const done: MujocoWorkerResponse = {
          id: req.id,
          type: "poke_done",
          ok: true,
          nominal,
          forked,
          overlay,
          ghostSamples,
        };
        self.postMessage(done);
        return;
      }

      throw new Error(`Unsupported MuJoCo worker request type: '${String((req as { type?: unknown }).type)}'`);
    } catch (err) {
      const response: MujocoWorkerResponse = {
        id: req.id,
        type: "error",
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      self.postMessage(response);
    } finally {
      activeAbortControllers.delete(req.id);
    }
  };
}
