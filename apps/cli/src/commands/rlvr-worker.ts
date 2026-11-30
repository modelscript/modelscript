// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  RlvrEnvironment,
  loadRlvrEnvBundlesFromRoot,
  registerCustomRlvrEnv,
  type RlvrVerdict,
} from "@modelscript/rlvr-core";
import { parentPort, workerData } from "node:worker_threads";

export interface RlvrWorkerData {
  envDirs?: string[] | undefined;
}

export interface RlvrWorkerVerifyRequest {
  jobId: number;
  type: "verify";
  envId: string;
  seed: number;
  files: Record<string, string>;
  tenantId?: string | undefined;
}

export interface RlvrBatchVerifyItemResult {
  seed: number;
  reward: number;
  passed: boolean;
  rewardHacking: boolean;
  timedOut?: boolean | undefined;
  error?: string | undefined;
  verdict?: RlvrVerdict | undefined;
}

export interface RlvrWorkerVerifyResponse {
  jobId: number;
  ok: boolean;
  result?: RlvrBatchVerifyItemResult | undefined;
  error?: string | undefined;
}

const initData = (workerData ?? {}) as RlvrWorkerData;
if (Array.isArray(initData.envDirs)) {
  for (const dir of initData.envDirs) {
    if (typeof dir === "string" && dir.trim().length > 0) {
      const specs = loadRlvrEnvBundlesFromRoot(dir);
      for (const spec of specs) {
        registerCustomRlvrEnv(spec);
      }
    }
  }
}

if (parentPort) {
  const port = parentPort;
  port.on("message", async (msg: RlvrWorkerVerifyRequest) => {
    if (!msg || msg.type !== "verify") return;
    try {
      const env = new RlvrEnvironment(msg.envId, msg.seed, {
        tenantId: msg.tenantId ?? "rlvr-worker",
      });
      env.reset(msg.seed);
      for (const [filePath, content] of Object.entries(msg.files ?? {})) {
        await env.step({
          type: "edit_file",
          path: filePath,
          content: String(content),
        });
      }
      const verdict = await env.verify();
      const response: RlvrWorkerVerifyResponse = {
        jobId: msg.jobId,
        ok: true,
        result: {
          seed: msg.seed,
          reward: verdict.reward,
          passed: verdict.passed,
          rewardHacking: verdict.rewardHacking.isRewardHacking,
          verdict,
        },
      };
      port.postMessage(response);
    } catch (err) {
      const response: RlvrWorkerVerifyResponse = {
        jobId: msg.jobId,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
      port.postMessage(response);
    }
  });
}
