// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Browser-safe MuJoCo-WASM rollout runner with transparent Web Worker offload
 * and automatic in-thread fallback when Workers are unavailable.
 */

import type { Verification3DOverlayPayload } from "@modelscript/cad";
import type { DenseReluLayer } from "@modelscript/formal";
import {
  registerMujocoWasmLoader,
  runMujocoRollout,
  trainMujocoReluPolicy,
  verifyArm6DofClosedLoop,
  type Arm6DofContractThresholds,
  type Arm6DofVerificationResult,
  type GhostPoseSample,
  type MujocoRolloutConfig,
  type MujocoRolloutResult,
  type MujocoWasmModule,
  type PolicyTrainOptions,
  type PolicyTrainStepMetric,
  type TrainedArmPolicyBundle,
} from "@modelscript/simulate";
import { buildMujocoGhostSamples, toMujocoVerification3DOverlay, type MujocoGhostCornerInput } from "./mujoco-animator";
import {
  resolveRolloutConfigWithPolicySpec,
  type MujocoArm6DofPolicySpec,
  type MujocoWasmLoadStatus,
  type MujocoWorkerCornerSpec,
  type MujocoWorkerRequest,
  type MujocoWorkerResponse,
} from "./mujoco.worker";

export type { MujocoArm6DofPolicySpec };

interface PendingWorkerEntry {
  onMessage: (msg: MujocoWorkerResponse) => void;
  onErrorFallback: () => void;
}

let pooledMujocoWorker: Worker | null = null;
const pendingWorkerRequests = new Map<string, PendingWorkerEntry>();

export function disposeMujocoWorker(): void {
  if (pooledMujocoWorker) {
    try {
      pooledMujocoWorker.terminate();
    } catch {
      // ignore termination failure
    }
    pooledMujocoWorker = null;
  }
  pendingWorkerRequests.clear();
}

export function getPooledMujocoWorker(): Worker | null {
  if (typeof Worker === "undefined") return null;
  if (pooledMujocoWorker) return pooledMujocoWorker;
  try {
    const worker = new Worker(new URL("./mujoco.worker.js", import.meta.url), { type: "module" });
    worker.onmessage = (ev: MessageEvent<MujocoWorkerResponse>) => {
      const msg = ev.data;
      if (!msg?.id) return;
      const entry = pendingWorkerRequests.get(msg.id);
      if (!entry) return;
      entry.onMessage(msg);
    };
    worker.onerror = () => {
      const stale = Array.from(pendingWorkerRequests.values());
      disposeMujocoWorker();
      for (const entry of stale) {
        entry.onErrorFallback();
      }
    };
    pooledMujocoWorker = worker;
    return worker;
  } catch {
    return null;
  }
}

export interface MujocoRolloutBundleResult {
  result: MujocoRolloutResult;
  overlay: Verification3DOverlayPayload;
  cornerResults: Array<{ id: string; result: MujocoRolloutResult }>;
  ghostSamples: GhostPoseSample[];
}

async function runMujocoInThread(
  config: MujocoRolloutConfig,
  corners?: MujocoWorkerCornerSpec[],
  policySpec?: MujocoArm6DofPolicySpec,
): Promise<MujocoRolloutBundleResult> {
  const result = await runMujocoRollout(resolveRolloutConfigWithPolicySpec(config, policySpec));
  const cornerResults: Array<{ id: string; result: MujocoRolloutResult }> = [];
  const ghostInputs: MujocoGhostCornerInput[] = [];

  for (const corner of corners ?? []) {
    const cornerCfg = resolveRolloutConfigWithPolicySpec(config, policySpec);
    const cRes = await runMujocoRollout({
      ...cornerCfg,
      randomization: {
        ...cornerCfg.randomization,
        ...corner.randomization,
      },
    });
    cornerResults.push({ id: corner.id, result: cRes });
    ghostInputs.push({
      label: corner.id,
      rollout: cRes,
      isCounterexample: cRes.clearanceHistory.some((c) => c.isViolation),
    });
  }

  const overlay = toMujocoVerification3DOverlay(result, config.spaceAnchor, ghostInputs);
  const ghostSamples = buildMujocoGhostSamples([{ label: "nominal", rollout: result }, ...ghostInputs]);
  return { result, overlay, cornerResults, ghostSamples };
}

function runPooledWorkerRequest<T>(
  reqId: string,
  payload: MujocoWorkerRequest,
  handlers: {
    onProgress?: ((msg: MujocoWorkerResponse) => void) | undefined;
    onSuccess: (msg: MujocoWorkerResponse) => T;
    fallback: () => Promise<T>;
  },
): Promise<T> {
  const worker = getPooledMujocoWorker();
  if (!worker) {
    return handlers.fallback();
  }

  return new Promise<T>((resolve, reject) => {
    pendingWorkerRequests.set(reqId, {
      onMessage: (msg) => {
        if (msg.type === "wasm_status" || msg.type === "train_progress") {
          handlers.onProgress?.(msg);
          return;
        }
        pendingWorkerRequests.delete(reqId);
        if (!msg.ok) {
          reject(new Error(msg.error));
          return;
        }
        resolve(handlers.onSuccess(msg));
      },
      onErrorFallback: () => {
        pendingWorkerRequests.delete(reqId);
        void handlers.fallback().then(resolve, reject);
      },
    });
    worker.postMessage(payload);
  });
}

/**
 * Runs a MuJoCo rollout inside the pooled `mujoco.worker.ts` when Web Workers are supported,
 * falling back cleanly to deterministic in-thread execution otherwise.
 */
export async function runMujocoRolloutAsync(
  config: MujocoRolloutConfig,
  corners?: MujocoWorkerCornerSpec[],
  mujocoWasmUrl?: string,
  onStatus?: (status: MujocoWasmLoadStatus) => void,
  policySpec?: MujocoArm6DofPolicySpec,
): Promise<MujocoRolloutBundleResult> {
  const fallback = async () => {
    registerInThreadMujocoWasmUrl(mujocoWasmUrl);
    return runMujocoInThread(config, corners, policySpec);
  };

  if (typeof Worker === "undefined") {
    return fallback();
  }

  const reqId = `mj_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return runPooledWorkerRequest(
    reqId,
    {
      id: reqId,
      type: "run_rollout",
      config,
      ...(policySpec ? { policySpec } : {}),
      corners,
      ...(mujocoWasmUrl ? { mujocoWasmUrl } : {}),
    },
    {
      fallback,
      onProgress: (msg) => {
        if (msg.type === "wasm_status") onStatus?.(msg.status);
      },
      onSuccess: (msg) => {
        if (msg.type !== "run_rollout") {
          throw new Error(`Unexpected worker response type: ${msg.type}`);
        }
        const ghostInputs: MujocoGhostCornerInput[] = msg.cornerResults.map((c) => ({
          label: c.id,
          rollout: c.result,
          isCounterexample: c.result.clearanceHistory.some((clr) => clr.isViolation),
        }));
        return {
          result: msg.result,
          overlay: msg.overlay,
          cornerResults: msg.cornerResults,
          ghostSamples: buildMujocoGhostSamples([{ label: "nominal", rollout: msg.result }, ...ghostInputs]),
        };
      },
    },
  );
}

export interface MujocoWrenchForkOptions {
  forkTimeSec: number;
  bodyName: string;
  force: [number, number, number];
  torque?: [number, number, number] | undefined;
  wrenchDurationSec?: number | undefined;
  cornerId?: string | undefined;
}

export interface MujocoWrenchForkResult {
  nominal: MujocoRolloutResult;
  forked: MujocoRolloutResult;
  overlay: Verification3DOverlayPayload;
  ghostSamples: GhostPoseSample[];
  cornerSpec: {
    id: string;
    description: string;
    paramOverrides: Record<string, number>;
  };
}

/**
 * Interactive "Click-to-Poke" + RLVR Corner Forking: runs nominal rollout alongside
 * a perturbed rollout with an external wrench injected at `forkTimeSec`, returning
 * combined 3D overlay + ghost samples + an exportable RLVR perturbation corner spec.
 */
export async function forkMujocoRolloutWithWrench(
  config: MujocoRolloutConfig,
  opts: MujocoWrenchForkOptions,
  policySpec?: MujocoArm6DofPolicySpec,
): Promise<MujocoWrenchForkResult> {
  const duration = opts.wrenchDurationSec ?? 0.25;
  const cornerId = opts.cornerId ?? `poke_${opts.bodyName}_${Math.round(opts.forkTimeSec * 1000)}ms`;

  const nomCfg = resolveRolloutConfigWithPolicySpec(config, policySpec);
  const forkCfg = resolveRolloutConfigWithPolicySpec(config, policySpec);
  const [nominal, forked] = await Promise.all([
    runMujocoRollout(nomCfg),
    runMujocoRollout({
      ...forkCfg,
      externalWrenches: [
        ...(forkCfg.externalWrenches ?? []),
        {
          bodyName: opts.bodyName,
          startSec: opts.forkTimeSec,
          endSec: opts.forkTimeSec + duration,
          force: opts.force,
          ...(opts.torque ? { torque: opts.torque } : {}),
        },
      ],
    }),
  ]);

  const cornerInputs: MujocoGhostCornerInput[] = [
    {
      label: cornerId,
      paramValues: {
        pushForceX: opts.force[0],
        pushForceY: opts.force[1],
        pushForceZ: opts.force[2],
      },
      isCounterexample: forked.clearanceHistory.some((c) => c.isViolation),
      rollout: forked,
    },
  ];

  const overlay = toMujocoVerification3DOverlay(forked, config.spaceAnchor, [{ label: "nominal", rollout: nominal }]);
  const ghostSamples = buildMujocoGhostSamples([{ label: "nominal", rollout: nominal }, ...cornerInputs]);

  return {
    nominal,
    forked,
    overlay,
    ghostSamples,
    cornerSpec: {
      id: cornerId,
      description: `Interactive wrench [${opts.force.join(", ")}] N on '${opts.bodyName}' at t=${opts.forkTimeSec}s`,
      paramOverrides: {
        pushForceX: opts.force[0],
        pushForceY: opts.force[1],
        pushForceZ: opts.force[2],
      },
    },
  };
}

function registerInThreadMujocoWasmUrl(mujocoWasmUrl?: string): void {
  if (!mujocoWasmUrl) return;
  registerMujocoWasmLoader(async () => {
    const mod = (await import(/* @vite-ignore */ mujocoWasmUrl)) as {
      default?: () => Promise<MujocoWasmModule>;
    } & Partial<MujocoWasmModule>;
    return typeof mod.default === "function" ? mod.default() : (mod as MujocoWasmModule);
  });
}

/**
 * Trains the 6-DOF robotic arm ReLU policy in the pooled `mujoco.worker.ts` (falling back
 * cleanly to in-thread execution when Workers are unavailable).
 */
export async function trainMujocoPolicyAsync(
  options: PolicyTrainOptions & {
    mujocoWasmUrl?: string | undefined;
    onStatus?: ((status: MujocoWasmLoadStatus) => void) | undefined;
  } = {},
  onProgress?: (metric: PolicyTrainStepMetric) => void,
): Promise<TrainedArmPolicyBundle> {
  const { mujocoWasmUrl, onStatus, ...trainOpts } = options;
  const fallback = async () => {
    registerInThreadMujocoWasmUrl(mujocoWasmUrl);
    return trainMujocoReluPolicy({
      ...trainOpts,
      onProgress: (m) => {
        onProgress?.(m);
        trainOpts.onProgress?.(m);
      },
    });
  };

  if (typeof Worker === "undefined") {
    return fallback();
  }

  const reqId = `mj_train_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const { onProgress: _ignored, ...serializableOpts } = trainOpts;
  return runPooledWorkerRequest(
    reqId,
    {
      id: reqId,
      type: "train_policy",
      options: serializableOpts,
      mujocoWasmUrl,
    },
    {
      fallback,
      onProgress: (msg) => {
        if (msg.type === "wasm_status") onStatus?.(msg.status);
        else if (msg.type === "train_progress") {
          onProgress?.(msg.metric);
          trainOpts.onProgress?.(msg.metric);
        }
      },
      onSuccess: (msg) => {
        if (msg.type !== "train_done") {
          throw new Error(`Unexpected worker response type: ${msg.type}`);
        }
        return msg.bundle;
      },
    },
  );
}

export interface VerifyMujocoPolicyBundle {
  verification: Arm6DofVerificationResult;
  ghostSamples: GhostPoseSample[];
}

/**
 * Runs closed-loop CROWN + multi-corner STL + Modelica thermal/torque verification
 * (with optional CBF safety shield) inside the pooled `mujoco.worker.ts`.
 */
export async function verifyMujocoPolicyAsync(options: {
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
  onStatus?: ((status: MujocoWasmLoadStatus) => void) | undefined;
}): Promise<VerifyMujocoPolicyBundle> {
  const { mujocoWasmUrl, onStatus, ...verifyOpts } = options;
  const fallback = async (): Promise<VerifyMujocoPolicyBundle> => {
    registerInThreadMujocoWasmUrl(mujocoWasmUrl);
    const verification = await verifyArm6DofClosedLoop(verifyOpts);
    const ghostSamples = buildMujocoGhostSamples(
      verification.corners.map((c) => ({
        label: c.label,
        rollout: c.rollout,
        isCounterexample: !c.isSafe,
      })),
    );
    return { verification, ghostSamples };
  };

  if (typeof Worker === "undefined") {
    return fallback();
  }

  const reqId = `mj_ver_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return runPooledWorkerRequest(
    reqId,
    {
      id: reqId,
      type: "verify_policy",
      reluLayers: options.reluLayers,
      enableFault: options.enableFault,
      enableCbfShield: options.enableCbfShield,
      backend: options.backend,
      mjcfXml: options.mjcfXml,
      goalPos: options.goalPos,
      keepOutMin: options.keepOutMin,
      keepOutMax: options.keepOutMax,
      thresholds: options.thresholds,
      mujocoWasmUrl,
    },
    {
      fallback,
      onProgress: (msg) => {
        if (msg.type === "wasm_status") onStatus?.(msg.status);
      },
      onSuccess: (msg) => {
        if (msg.type !== "verify_done") {
          throw new Error(`Unexpected worker response type: ${msg.type}`);
        }
        return {
          verification: msg.verification,
          ghostSamples: msg.ghostSamples,
        };
      },
    },
  );
}

/**
 * Injects an external wrench disturbance on a 6-DOF robot link inside the pooled MuJoCo worker,
 * returning nominal + perturbed trajectories, 3D comparison overlay, and ghost samples.
 */
export async function pokeArm6DofWrenchAsync(options: {
  config: MujocoRolloutConfig;
  policySpec?: MujocoArm6DofPolicySpec | undefined;
  forkTimeSec?: number | undefined;
  bodyName?: string | undefined;
  force?: [number, number, number] | undefined;
  wrenchDurationSec?: number | undefined;
  mujocoWasmUrl?: string | undefined;
  onStatus?: ((status: MujocoWasmLoadStatus) => void) | undefined;
}): Promise<MujocoWrenchForkResult> {
  const forkTimeSec = options.forkTimeSec ?? 0.35;
  const bodyName = options.bodyName ?? "forearm";
  const force: [number, number, number] = options.force ?? [0, -25, 10];
  const wrenchDurationSec = options.wrenchDurationSec ?? 0.25;
  const cornerId = `poke_${bodyName}_${Math.round(forkTimeSec * 1000)}ms`;

  const fallback = async (): Promise<MujocoWrenchForkResult> => {
    registerInThreadMujocoWasmUrl(options.mujocoWasmUrl);
    return forkMujocoRolloutWithWrench(
      options.config,
      {
        forkTimeSec,
        bodyName,
        force,
        wrenchDurationSec,
        cornerId,
      },
      options.policySpec,
    );
  };

  if (typeof Worker === "undefined") {
    return fallback();
  }

  const reqId = `mj_poke_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  return runPooledWorkerRequest(
    reqId,
    {
      id: reqId,
      type: "poke_wrench",
      config: options.config,
      ...(options.policySpec ? { policySpec: options.policySpec } : {}),
      forkTimeSec,
      bodyName,
      force,
      wrenchDurationSec,
      mujocoWasmUrl: options.mujocoWasmUrl,
    },
    {
      fallback,
      onProgress: (msg) => {
        if (msg.type === "wasm_status") options.onStatus?.(msg.status);
      },
      onSuccess: (msg) => {
        if (msg.type !== "poke_done") {
          throw new Error(`Unexpected worker response type: ${msg.type}`);
        }
        return {
          nominal: msg.nominal,
          forked: msg.forked,
          overlay: msg.overlay,
          ghostSamples: msg.ghostSamples,
          cornerSpec: {
            id: cornerId,
            description: `Interactive wrench [${force.join(", ")}] N on '${bodyName}' at t=${forkTimeSec}s`,
            paramOverrides: { pushForceX: force[0], pushForceY: force[1], pushForceZ: force[2] },
          },
        };
      },
    },
  );
}
