// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dedicated Web Worker for non-blocking browser-local MuJoCo-WASM rollouts
 * and multi-corner `Verification3DOverlayPayload` generation.
 */

import type { Verification3DOverlayPayload } from "@modelscript/cad";
import {
  runMujocoRollout,
  type MujocoDomainRandomization,
  type MujocoRolloutConfig,
  type MujocoRolloutResult,
} from "@modelscript/simulate";
import { toMujocoVerification3DOverlay, type MujocoGhostCornerInput } from "./mujoco-animator";

export interface MujocoWorkerCornerSpec {
  id: string;
  randomization?: MujocoDomainRandomization | undefined;
}

export type MujocoWorkerRequest = {
  id: string;
  type: "run_rollout";
  config: MujocoRolloutConfig;
  corners?: MujocoWorkerCornerSpec[] | undefined;
};

export type MujocoWorkerResponse =
  | {
      id: string;
      ok: true;
      result: MujocoRolloutResult;
      overlay: Verification3DOverlayPayload;
      cornerResults: Array<{ id: string; result: MujocoRolloutResult }>;
    }
  | {
      id: string;
      ok: false;
      error: string;
    };

self.onmessage = async (ev: MessageEvent<MujocoWorkerRequest>) => {
  const req = ev.data;
  try {
    if (req.type !== "run_rollout") {
      throw new Error(`Unsupported MuJoCo worker request type: '${String((req as { type?: unknown }).type)}'`);
    }
    const result = await runMujocoRollout(req.config);
    const cornerResults: Array<{ id: string; result: MujocoRolloutResult }> = [];
    const ghostInputs: MujocoGhostCornerInput[] = [];

    for (const corner of req.corners ?? []) {
      const cRes = await runMujocoRollout({
        ...req.config,
        randomization: {
          ...req.config.randomization,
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

    const overlay = toMujocoVerification3DOverlay(result, req.config.spaceAnchor, ghostInputs);
    const response: MujocoWorkerResponse = {
      id: req.id,
      ok: true,
      result,
      overlay,
      cornerResults,
    };
    self.postMessage(response);
  } catch (err) {
    const response: MujocoWorkerResponse = {
      id: req.id,
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
    self.postMessage(response);
  }
};
