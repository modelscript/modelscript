// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Browser-safe MuJoCo-WASM rollout runner with transparent Web Worker offload
 * and automatic in-thread fallback when Workers are unavailable.
 */

import type { Verification3DOverlayPayload } from "@modelscript/cad";
import {
  runMujocoRollout,
  type GhostPoseSample,
  type MujocoRolloutConfig,
  type MujocoRolloutResult,
} from "@modelscript/simulate";
import { buildMujocoGhostSamples, toMujocoVerification3DOverlay, type MujocoGhostCornerInput } from "./mujoco-animator";
import type { MujocoWorkerCornerSpec, MujocoWorkerRequest, MujocoWorkerResponse } from "./mujoco.worker";

export interface MujocoRolloutBundleResult {
  result: MujocoRolloutResult;
  overlay: Verification3DOverlayPayload;
  cornerResults: Array<{ id: string; result: MujocoRolloutResult }>;
  ghostSamples: GhostPoseSample[];
}

async function runMujocoInThread(
  config: MujocoRolloutConfig,
  corners?: MujocoWorkerCornerSpec[],
): Promise<MujocoRolloutBundleResult> {
  const result = await runMujocoRollout(config);
  const cornerResults: Array<{ id: string; result: MujocoRolloutResult }> = [];
  const ghostInputs: MujocoGhostCornerInput[] = [];

  for (const corner of corners ?? []) {
    const cRes = await runMujocoRollout({
      ...config,
      randomization: {
        ...config.randomization,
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

/**
 * Runs a MuJoCo rollout inside `mujoco.worker.ts` when Web Workers are supported,
 * falling back cleanly to deterministic in-thread execution otherwise.
 */
export async function runMujocoRolloutAsync(
  config: MujocoRolloutConfig,
  corners?: MujocoWorkerCornerSpec[],
): Promise<MujocoRolloutBundleResult> {
  if (typeof Worker === "undefined") {
    return runMujocoInThread(config, corners);
  }

  return new Promise<MujocoRolloutBundleResult>((resolve, reject) => {
    let worker: Worker | null = null;
    try {
      worker = new Worker(new URL("./mujoco.worker.js", import.meta.url), { type: "module" });
    } catch {
      void runMujocoInThread(config, corners).then(resolve, reject);
      return;
    }

    const reqId = `mj_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const cleanup = () => {
      try {
        worker?.terminate();
      } catch {
        // ignore termination error
      }
      worker = null;
    };

    worker.onmessage = (ev: MessageEvent<MujocoWorkerResponse>) => {
      const msg = ev.data;
      if (!msg || msg.id !== reqId) return;
      cleanup();
      if (!msg.ok) {
        reject(new Error(msg.error));
        return;
      }
      const ghostInputs: MujocoGhostCornerInput[] = msg.cornerResults.map((c) => ({
        label: c.id,
        rollout: c.result,
        isCounterexample: c.result.clearanceHistory.some((clr) => clr.isViolation),
      }));
      resolve({
        result: msg.result,
        overlay: msg.overlay,
        cornerResults: msg.cornerResults,
        ghostSamples: buildMujocoGhostSamples([{ label: "nominal", rollout: msg.result }, ...ghostInputs]),
      });
    };

    worker.onerror = () => {
      cleanup();
      void runMujocoInThread(config, corners).then(resolve, reject);
    };

    const payload: MujocoWorkerRequest = {
      id: reqId,
      type: "run_rollout",
      config,
      corners,
    };
    worker.postMessage(payload);
  });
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
): Promise<MujocoWrenchForkResult> {
  const duration = opts.wrenchDurationSec ?? 0.25;
  const cornerId = opts.cornerId ?? `poke_${opts.bodyName}_${Math.round(opts.forkTimeSec * 1000)}ms`;

  const [nominal, forked] = await Promise.all([
    runMujocoRollout(config),
    runMujocoRollout({
      ...config,
      externalWrenches: [
        ...(config.externalWrenches ?? []),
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

  const overlay = toMujocoVerification3DOverlay(nominal, config.spaceAnchor, cornerInputs);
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
