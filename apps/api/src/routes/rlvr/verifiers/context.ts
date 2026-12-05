// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLVR router context builder (discovery cache, durable store, Ed25519 signer,
 * deterministic server-side gate executor, and JSONL leaderboard sync).
 */

import { evaluateRlvrSubmission, projectAgentWorkspace, sampleProceduralParams } from "@modelscript/ml";
import { createServerRlvrGateExecutor, extractSubmissionFiles, isSafeSubmissionPath } from "@modelscript/rlvr-core";
import { MANIFEST_FILENAME } from "@modelscript/runtime";
import path from "node:path";
import { RlvrHubStore, type RlvrLeaderboardEntry, type RlvrStoredCertificate } from "../../../services/rlvr-store.js";
import { createRlvrSigner } from "../rlvr-certificates.js";
import { DEFAULT_EXAMPLES_ROOT, discoverEnvironments, resolveHubStorageDir } from "./discovery.js";
import { appendLeaderboardJsonl, loadLeaderboardJsonl } from "./leaderboard.js";
import type { DiscoveredRlvrEnv, RlvrEnvironmentCard, RlvrRouterContext, RlvrRouterOptions } from "./types.js";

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

  let discoveryCache: Promise<DiscoveredRlvrEnv[]> | null = null;

  function getEnvironments(): Promise<DiscoveredRlvrEnv[]> {
    if (!discoveryCache) {
      discoveryCache = discoverEnvironments(examplesRoot, options.storageDataDir, options.extraEnvDirs).catch((err) => {
        discoveryCache = null;
        throw err;
      });
    }
    return discoveryCache;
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
  ): Promise<{
    submissionFiles: Record<string, string>;
    verification: Awaited<ReturnType<typeof evaluateRlvrSubmission>>;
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

    const verification = await evaluateRlvrSubmission({
      manifest: env.normalizedManifest,
      seed,
      workspaceFiles: mergedWorkspace,
      agentFiles,
      params,
      executor: gateExecutor,
      tenantId: env.envId,
    });

    return { submissionFiles, verification };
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
