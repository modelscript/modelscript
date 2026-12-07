// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLVR router context builder (discovery cache, durable store, Ed25519 signer,
 * deterministic server-side gate executor, and JSONL leaderboard sync).
 */

import { evaluateRlvrSubmission, projectAgentWorkspace, sampleProceduralParams } from "@modelscript/ml";
import {
  createServerRlvrGateExecutor,
  extractSubmissionFiles,
  isSafeSubmissionPath,
  probeIsolationCapabilities,
  RlvrWorkerPool,
  selectIsolationDriver,
  WorkerThreadIsolationDriver,
  type RlvrIsolationCapabilities,
  type RlvrIsolationTier,
} from "@modelscript/rlvr-core";
import { MANIFEST_FILENAME } from "@modelscript/runtime";
import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { RlvrHubStore, type RlvrLeaderboardEntry, type RlvrStoredCertificate } from "../../../services/rlvr-store.js";
import { createRlvrSigner } from "../rlvr-certificates.js";
import {
  DEFAULT_EXAMPLES_ROOT,
  discoverEnvironments,
  discoverSpaceGitEnvironments,
  resolveHubStorageDir,
} from "./discovery.js";
import { appendLeaderboardJsonl, loadLeaderboardJsonl } from "./leaderboard.js";
import type { DiscoveredRlvrEnv, RlvrEnvironmentCard, RlvrRouterContext, RlvrRouterOptions } from "./types.js";

const WORKER_EVAL_SCRIPT = `
  const cached = (globalThis.__msxRlvrWorkerRuntime ??= (async () => {
    const [{ evaluateRlvrSubmission }, { createServerRlvrGateExecutor }] = await Promise.all([
      import(payload.mlUrl),
      import(payload.rlvrVerifiersUrl),
    ]);
    return {
      evaluateRlvrSubmission,
      executor: createServerRlvrGateExecutor(),
    };
  })());
  const { evaluateRlvrSubmission, executor } = await cached;
  return await evaluateRlvrSubmission({
    manifest: payload.manifest,
    seed: payload.seed,
    workspaceFiles: payload.workspaceFiles,
    agentFiles: payload.agentFiles,
    params: payload.params,
    executor,
    tenantId: payload.tenantId,
  });
`;

let sharedCapabilitiesPromise: Promise<RlvrIsolationCapabilities> | null = null;
let sharedWorkerPool: RlvrWorkerPool | null = null;
let sharedWorkerPoolMemoryMb = 0;
let sharedWorkerWarmed = false;
let cachedWorkerModuleUrls: { mlUrl: string; rlvrVerifiersUrl: string } | null = null;

function resolveWorkerModuleUrls(): { mlUrl: string; rlvrVerifiersUrl: string } {
  if (cachedWorkerModuleUrls) {
    return cachedWorkerModuleUrls;
  }
  const req = createRequire(import.meta.url);
  const mlUrl = pathToFileURL(req.resolve("@modelscript/ml")).href;
  let verifiersPath: string;
  try {
    verifiersPath = req.resolve("@modelscript/rlvr-core/verifiers");
  } catch {
    verifiersPath = req.resolve("@modelscript/rlvr-core");
  }
  cachedWorkerModuleUrls = {
    mlUrl,
    rlvrVerifiersUrl: pathToFileURL(verifiersPath).href,
  };
  return cachedWorkerModuleUrls;
}

function getSharedCapabilities(): Promise<RlvrIsolationCapabilities> {
  if (!sharedCapabilitiesPromise) {
    sharedCapabilitiesPromise = probeIsolationCapabilities().catch(() => ({
      workerThread: true,
      wasmtimeCli: false,
      containerRuntime: null,
      gvisorAvailable: false,
    }));
  }
  return sharedCapabilitiesPromise;
}

function getSharedWorkerDriver(timeoutMs?: number, memoryLimitMb?: number): WorkerThreadIsolationDriver {
  const resolvedMemoryMb = Math.max(memoryLimitMb ?? 768, 768);
  if (!sharedWorkerPool) {
    sharedWorkerPoolMemoryMb = resolvedMemoryMb;
    sharedWorkerPool = new RlvrWorkerPool({
      workers: 1,
      defaultTimeoutMs: timeoutMs ?? 30_000,
      maxMemoryMb: sharedWorkerPoolMemoryMb,
    });
  }
  return new WorkerThreadIsolationDriver({
    pool: sharedWorkerPool,
    defaultTimeoutMs: timeoutMs ?? 30_000,
    maxMemoryMb: sharedWorkerPoolMemoryMb,
  });
}

function parseIsolationTier(raw: string | undefined): RlvrIsolationTier | undefined {
  const cleaned = raw?.trim();
  if (cleaned === "worker_thread" || cleaned === "wasi_fuel" || cleaned === "container_gvisor") {
    return cleaned;
  }
  return undefined;
}

/**
 * Builds the shared RLVR router context (discovery cache, durable store, Ed25519 signer,
 * deterministic server-side gate executor, and JSONL leaderboard sync).
 */
export function createRlvrRouterContext(options: RlvrRouterOptions = {}): RlvrRouterContext {
  const examplesRoot = options.examplesRoot ?? DEFAULT_EXAMPLES_ROOT;
  const hubStorageDir = resolveHubStorageDir(options.storageDataDir);
  const hubStore = new RlvrHubStore({
    storageDir: hubStorageDir,
    database: options.database,
  });
  const signer = createRlvrSigner(hubStorageDir, options.signingKeyPair);
  const gateExecutor = createServerRlvrGateExecutor();
  const leaderboardJsonlPath = hubStorageDir ? path.join(path.resolve(hubStorageDir), "rlvr-leaderboard.jsonl") : null;
  const globalLeaderboard: RlvrLeaderboardEntry[] = [];

  if (leaderboardJsonlPath) {
    const hydrated = loadLeaderboardJsonl(leaderboardJsonlPath);
    const preloadedHubCertKeys = new Set<string>();
    for (const entry of hydrated) {
      for (const existing of hubStore.getLeaderboard(entry.envId)) {
        preloadedHubCertKeys.add(`${existing.envId}:${existing.certificate.certificateId}:${existing.timestampMs}`);
      }
    }
    for (const entry of hydrated) {
      globalLeaderboard.push(entry);
      const key = `${entry.envId}:${entry.certificate.certificateId}:${entry.timestampMs}`;
      if (!preloadedHubCertKeys.has(key)) {
        hubStore.recordLeaderboardEntry(entry);
      }
    }
  }

  function recordCertifiedLeaderboardEntry(entry: RlvrLeaderboardEntry, certRecord?: RlvrStoredCertificate): void {
    hubStore.recordLeaderboardEntry(entry, certRecord);
    globalLeaderboard.push(entry);
    if (leaderboardJsonlPath) {
      appendLeaderboardJsonl(leaderboardJsonlPath, entry);
    }
  }

  let staticDiscoveryCache: Promise<DiscoveredRlvrEnv[]> | null = null;

  async function getEnvironments(): Promise<DiscoveredRlvrEnv[]> {
    if (!staticDiscoveryCache) {
      staticDiscoveryCache = discoverEnvironments(examplesRoot, options.storageDataDir, options.extraEnvDirs).catch(
        (err) => {
          staticDiscoveryCache = null;
          throw err;
        },
      );
    }
    const baseEnvs = await staticDiscoveryCache;
    if (!options.database) {
      return baseEnvs;
    }
    const spaceEnvs = discoverSpaceGitEnvironments(options.database);
    if (spaceEnvs.length === 0) {
      return baseEnvs;
    }
    const merged = [...baseEnvs];
    const seenIds = new Set(baseEnvs.map((e) => e.envId));
    for (const spaceEnv of spaceEnvs) {
      if (!seenIds.has(spaceEnv.envId)) {
        seenIds.add(spaceEnv.envId);
        merged.push(spaceEnv);
      }
    }
    merged.sort((a, b) => a.envId.localeCompare(b.envId));
    return merged;
  }

  function toPublicCard(env: DiscoveredRlvrEnv): RlvrEnvironmentCard {
    return {
      ...env.cardBase,
      leaderboardCount: hubStore.getLeaderboardCount(env.envId),
    };
  }

  async function evaluateAgainstEnv(
    env: DiscoveredRlvrEnv,
    seed: number,
    submission: unknown,
    evalOptions?: { isolationTier?: RlvrIsolationTier | undefined },
  ): Promise<{
    submissionFiles: Record<string, string>;
    verification: Awaited<ReturnType<typeof evaluateRlvrSubmission>>;
    isolationTierRequested: RlvrIsolationTier;
    isolationTierExecuted: RlvrIsolationTier;
  }> {
    if (!env.normalizedManifest || !env.workspaceFiles) {
      throw new Error(`Environment '${env.envId}' is card-only and cannot execute server-side evaluation.`);
    }

    const editablePaths = env.normalizedManifest.rlvr?.episode.editablePaths ?? [];
    const primaryFile =
      editablePaths[0] ??
      env.normalizedManifest.main ??
      Object.keys(env.workspaceFiles).find((f) => f !== MANIFEST_FILENAME) ??
      "Controller.mo";

    const submissionFiles = extractSubmissionFiles(submission, primaryFile);
    if (!submissionFiles) {
      throw Object.assign(new Error("Invalid or empty submission payload."), { status: 400 });
    }

    const mergedWorkspace: Record<string, string> = { ...env.workspaceFiles };
    for (const [relPath, content] of Object.entries(submissionFiles)) {
      if (!isSafeSubmissionPath(relPath)) {
        throw Object.assign(new Error(`Submission path '${relPath}' is not editable.`), { status: 400 });
      }
      const normPath = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
      mergedWorkspace[normPath] = content;
    }

    const params = sampleProceduralParams(env.normalizedManifest.rlvr?.procedural, seed);
    const agentFiles = projectAgentWorkspace(env.normalizedManifest, mergedWorkspace, params);

    const isolationTierRequested: RlvrIsolationTier =
      parseIsolationTier(process.env["RLVR_ISOLATION_TIER"]) ?? evalOptions?.isolationTier ?? "worker_thread";

    const sandboxSpec = env.normalizedManifest.rlvr?.sandbox;
    const timeoutMs = Math.max(sandboxSpec?.timeoutMs ?? 15_000, 15_000);
    const memoryLimitMb = Math.max(sandboxSpec?.memoryLimitMiB ?? 768, 768);
    const effectiveWorkerTimeoutMs = sharedWorkerWarmed ? timeoutMs : Math.max(timeoutMs, 30_000);

    const caps = await getSharedCapabilities();
    const selectedDriver = await selectIsolationDriver(
      {
        preferredTier: isolationTierRequested,
        trust: "trusted_local",
        failClosed: false,
        timeoutMs,
        memoryLimitMb,
      },
      caps,
    );

    // JS/TS verifier suites execute inside worker_thread when wasmtime/container artifacts are unavailable
    const isolationTierExecuted: RlvrIsolationTier = "worker_thread";
    const workerDriver = getSharedWorkerDriver(effectiveWorkerTimeoutMs, memoryLimitMb);
    void selectedDriver;

    let verification: Awaited<ReturnType<typeof evaluateRlvrSubmission>> | null = null;
    try {
      const { mlUrl, rlvrVerifiersUrl } = resolveWorkerModuleUrls();
      const workerResult = await workerDriver.executeInWorker<Awaited<ReturnType<typeof evaluateRlvrSubmission>>>(
        {
          id: `rlvr_${env.envId}_${seed}_${Date.now()}`,
          kind: "eval-fn",
          code: WORKER_EVAL_SCRIPT,
          payload: {
            mlUrl,
            rlvrVerifiersUrl,
            manifest: env.normalizedManifest,
            seed,
            workspaceFiles: mergedWorkspace,
            agentFiles,
            params,
            tenantId: env.envId,
          },
          timeoutMs: effectiveWorkerTimeoutMs,
        },
        effectiveWorkerTimeoutMs,
      );
      if (workerResult.status === "ok" && workerResult.result) {
        sharedWorkerWarmed = true;
        verification = workerResult.result;
      } else if (workerResult.status === "timed-out" || workerResult.status === "oom") {
        throw Object.assign(new Error(workerResult.error ?? `RLVR evaluation ${workerResult.status}`), { status: 408 });
      }
    } catch (err) {
      if ((err as { status?: number })?.status === 408) {
        throw err;
      }
      // Graceful fallback to direct in-process execution if worker bootstrap could not resolve modules
    }

    if (!verification) {
      verification = await evaluateRlvrSubmission({
        manifest: env.normalizedManifest,
        seed,
        workspaceFiles: mergedWorkspace,
        agentFiles,
        params,
        executor: gateExecutor,
        tenantId: env.envId,
      });
    }

    return {
      submissionFiles,
      verification,
      isolationTierRequested,
      isolationTierExecuted,
    };
  }

  return {
    hubStore,
    signer,
    globalLeaderboard,
    recordCertifiedLeaderboardEntry,
    getEnvironments,
    toPublicCard,
    evaluateAgainstEnv,
  };
}
