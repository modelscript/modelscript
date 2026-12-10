// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  RlvrEnvironment,
  getOpenAiToolSchemas,
  getRlvrEnvSpec,
  listBenchmarkTasks,
  listPhysicalAiRlvrEnvs,
  listRlvrEnvs,
  loadRlvrEnvBundlesFromRoot,
  probeIsolationCapabilities,
  registerCustomRlvrEnv,
  selectIsolationDriver,
  type RlvrAction,
  type RlvrBenchmarkFilter,
  type RlvrBenchmarkSplit,
  type RlvrDifficultyTier,
  type RlvrEnvFile,
  type RlvrIsolationCapabilities,
  type RlvrIsolationTier,
  type RlvrWorkloadTrust,
} from "@modelscript/rlvr-core";
import crypto from "node:crypto";
import http from "node:http";
import os from "node:os";
import type { CommandModule } from "yargs";
import { RlvrWorkerPool } from "../lib/rlvr-worker-pool.js";

export interface RlvrServeArgs {
  host: string;
  port: number;
  envDir?: string[] | undefined;
  workers?: number | undefined;
  maxJobsPerWorker?: number | undefined;
  jobTimeoutMs?: number | undefined;
  isolationTrust?: RlvrWorkloadTrust | undefined;
  failClosed?: boolean | undefined;
}

interface EpisodeEntry {
  id: string;
  env: RlvrEnvironment;
  createdAtMs: number;
  lastAccessedAtMs: number;
}

const MAX_BODY_BYTES = 16 * 1024 * 1024;

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("Request body exceeds 16 MB limit");
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf-8").trim();
  if (!text) return {};
  const parsed = JSON.parse(text) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("JSON body must be an object");
  }
  return parsed as Record<string, unknown>;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  res.end(body);
}

function normalizeAction(raw: unknown): RlvrAction {
  if (typeof raw !== "object" || raw === null) {
    return { type: "check_diagnostics" };
  }
  const obj = raw as Record<string, unknown>;
  const rawType = String(obj["type"] ?? obj["tool"] ?? "check_diagnostics");
  if (rawType === "read_file") {
    return {
      type: "read_file",
      path: String(obj["path"] ?? ""),
    };
  }
  if (rawType === "edit_file") {
    return {
      type: "edit_file",
      path: String(obj["path"] ?? ""),
      content: String(obj["content"] ?? ""),
    };
  }
  if (rawType === "apply_patch") {
    return {
      type: "apply_patch",
      path: String(obj["path"] ?? ""),
      ...(obj["search"] !== undefined ? { search: String(obj["search"]) } : {}),
      ...(obj["replace"] !== undefined ? { replace: String(obj["replace"]) } : {}),
      ...(obj["patch"] !== undefined ? { patch: String(obj["patch"]) } : {}),
    };
  }
  if (rawType === "run_public_sim") {
    return {
      type: "run_public_sim",
      ...(obj["modelName"] !== undefined ? { modelName: String(obj["modelName"]) } : {}),
    };
  }
  if (rawType === "submit") {
    return obj["note"] !== undefined ? { type: "submit", note: String(obj["note"]) } : { type: "submit" };
  }
  return { type: "check_diagnostics" };
}

function toObservationPayload(env: RlvrEnvironment, obs: ReturnType<RlvrEnvironment["reset"]>) {
  const snapshot = env.snapshot();
  const filesRecord: Record<string, string> = {};
  for (const f of snapshot.publicFiles) {
    filesRecord[f.path] = f.content;
  }
  return {
    observation: {
      stepIndex: obs.stepIndex,
      actionType: obs.actionType,
      ok: obs.ok,
      diagnostics: obs.diagnostics,
      publicFiles: obs.publicFiles,
      files: filesRecord,
      simSummary: obs.simSummary,
      message: obs.message,
      sandbox: obs.sandbox,
    },
    reward: obs.reward,
    terminated: obs.done,
    truncated: false,
    info: {
      env_id: snapshot.envId,
      seed: snapshot.seed,
      stepIndex: obs.stepIndex,
      done: obs.done,
      ...(obs.verdict ? { verdict: obs.verdict, passed: obs.verdict.passed } : {}),
    },
  };
}

export interface RlvrServerIsolationStatus {
  trust: RlvrWorkloadTrust;
  tier: RlvrIsolationTier;
  failClosed: boolean;
  capabilities: RlvrIsolationCapabilities;
}

export async function startRlvrHttpServer(
  options: {
    host?: string | undefined;
    port?: number | undefined;
    envDirs?: string[] | undefined;
    workers?: number | undefined;
    maxJobsPerWorker?: number | undefined;
    jobTimeoutMs?: number | undefined;
    maxEpisodes?: number | undefined;
    episodeTtlMs?: number | undefined;
    isolationTrust?: RlvrWorkloadTrust | undefined;
    failClosed?: boolean | undefined;
  } = {},
): Promise<{
  server: http.Server;
  host: string;
  port: number;
  url: string;
  pool: RlvrWorkerPool;
  isolation: RlvrServerIsolationStatus;
  shutdown: () => Promise<void>;
}> {
  const host = options.host ?? "127.0.0.1";
  const requestedPort = options.port ?? 8765;
  const envDirs = (options.envDirs ?? []).filter((d) => typeof d === "string" && d.trim().length > 0);
  const maxEpisodes = Math.max(1, options.maxEpisodes ?? 2048);
  const episodeTtlMs = Math.max(1000, options.episodeTtlMs ?? 15 * 60 * 1000);
  const isolationTrust: RlvrWorkloadTrust = options.isolationTrust ?? "trusted_local";
  const failClosed = options.failClosed !== false;

  const capabilities = await probeIsolationCapabilities();
  const validationDriver = await selectIsolationDriver({ trust: isolationTrust, failClosed }, capabilities);
  let isolationTier: RlvrIsolationTier;
  try {
    isolationTier = validationDriver.tier;
  } finally {
    await validationDriver.dispose?.();
  }
  const isolation: RlvrServerIsolationStatus = {
    trust: isolationTrust,
    tier: isolationTier,
    failClosed,
    capabilities,
  };

  for (const dir of envDirs) {
    const loaded = loadRlvrEnvBundlesFromRoot(dir);
    for (const spec of loaded) {
      registerCustomRlvrEnv(spec);
    }
  }

  const pool = new RlvrWorkerPool({
    numWorkers: options.workers,
    maxJobsPerWorker: options.maxJobsPerWorker,
    jobTimeoutMs: options.jobTimeoutMs,
    envDirs,
  });

  const episodes = new Map<string, EpisodeEntry>();

  const pruneEpisodes = () => {
    const now = Date.now();
    for (const [id, entry] of episodes) {
      if (now - entry.lastAccessedAtMs > episodeTtlMs) {
        episodes.delete(id);
      }
    }
    while (episodes.size >= maxEpisodes) {
      let oldestId: string | undefined;
      let oldestTs = Infinity;
      for (const [id, entry] of episodes) {
        if (entry.lastAccessedAtMs < oldestTs) {
          oldestTs = entry.lastAccessedAtMs;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      episodes.delete(oldestId);
    }
  };

  const listAllAvailableEnvs = () => {
    const merged = [...listRlvrEnvs()];
    const seen = new Set(merged.map((e) => e.id));
    for (const phys of listPhysicalAiRlvrEnvs()) {
      if (!seen.has(phys.id)) {
        merged.push(phys);
        seen.add(phys.id);
      }
    }
    return merged;
  };

  const server = http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const reqUrl = new URL(req.url ?? "/", `http://${host}:${requestedPort}`);
    const pathname = reqUrl.pathname;

    try {
      if (method === "GET" && pathname === "/health") {
        pruneEpisodes();
        sendJson(res, 200, {
          status: "ok",
          activeEpisodes: episodes.size,
          envs: listAllAvailableEnvs().length,
          pool: pool.getStats(),
          isolation,
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/envs") {
        const envs = listAllAvailableEnvs().map((meta) => {
          const spec = getRlvrEnvSpec(meta.id, 0);
          return {
            ...meta,
            maxSteps: spec.limits.maxSteps,
            publicFiles: spec.publicFiles.map((f: RlvrEnvFile) => f.path),
          };
        });
        sendJson(res, 200, { envs });
        return;
      }

      const toolsMatch = /^\/v1\/envs\/(.+)\/tools$/.exec(pathname);
      if (method === "GET" && toolsMatch) {
        const envId = decodeURIComponent(toolsMatch[1]!);
        try {
          getRlvrEnvSpec(envId, 0);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          sendJson(res, 404, { error: msg });
          return;
        }
        sendJson(res, 200, {
          env_id: envId,
          tools: getOpenAiToolSchemas(),
        });
        return;
      }

      if (method === "GET" && pathname === "/v1/benchmarks") {
        const splitParam = reqUrl.searchParams.get("split");
        const difficultyParam = reqUrl.searchParams.get("difficulty");
        const dialectParam = reqUrl.searchParams.get("dialect");
        const familyParam = reqUrl.searchParams.get("family");
        const envIdParam = reqUrl.searchParams.get("envId") ?? reqUrl.searchParams.get("env_id");
        const limitParam = reqUrl.searchParams.get("limit");
        const offsetParam = reqUrl.searchParams.get("offset");

        const filter: RlvrBenchmarkFilter = {};
        if (splitParam === "train" || splitParam === "val" || splitParam === "sealed_test") {
          filter.split = splitParam as RlvrBenchmarkSplit;
        }
        if (
          difficultyParam === "easy" ||
          difficultyParam === "medium" ||
          difficultyParam === "hard" ||
          difficultyParam === "frontier"
        ) {
          filter.difficulty = difficultyParam as RlvrDifficultyTier;
        }
        if (dialectParam) filter.dialect = dialectParam;
        if (familyParam) filter.family = familyParam;
        if (envIdParam) filter.envId = envIdParam;

        const allTasks = listBenchmarkTasks(filter);
        const offset = offsetParam ? Math.max(0, Number.parseInt(offsetParam, 10) || 0) : 0;
        const limit = limitParam ? Math.max(1, Number.parseInt(limitParam, 10) || allTasks.length) : allTasks.length;
        const tasks = allTasks.slice(offset, offset + limit);

        sendJson(res, 200, {
          total: allTasks.length,
          offset,
          limit,
          tasks,
        });
        return;
      }

      if (method === "POST" && pathname === "/v1/episodes") {
        pruneEpisodes();
        const body = await readJsonBody(req);
        const envId = String(body["env_id"] ?? body["envId"] ?? "");
        if (!envId) {
          sendJson(res, 400, { error: "Missing required 'env_id'" });
          return;
        }
        const seed = Number(body["seed"] ?? 0);
        const maxSteps = body["max_steps"] !== undefined ? Number(body["max_steps"]) : undefined;
        const spec = getRlvrEnvSpec(envId, seed);
        if (maxSteps !== undefined && Number.isFinite(maxSteps) && maxSteps > 0) {
          spec.limits.maxSteps = maxSteps;
        }
        const env = new RlvrEnvironment(spec, seed, {
          tenantId: String(body["tenant_id"] ?? "rlvr-daemon"),
        });
        const obs = env.reset(seed, spec);
        const episodeId = crypto.randomUUID();
        const now = Date.now();
        episodes.set(episodeId, { id: episodeId, env, createdAtMs: now, lastAccessedAtMs: now });
        const payload = toObservationPayload(env, obs);
        sendJson(res, 201, {
          episode_id: episodeId,
          observation: payload.observation,
          info: payload.info,
        });
        return;
      }

      const forkMatch = /^\/v1\/episodes\/([^/]+)\/fork$/.exec(pathname);
      if (method === "POST" && forkMatch) {
        pruneEpisodes();
        const parentId = decodeURIComponent(forkMatch[1]!);
        const parentEntry = episodes.get(parentId);
        if (!parentEntry) {
          sendJson(res, 404, { error: `Episode '${parentId}' not found` });
          return;
        }
        const now = Date.now();
        parentEntry.lastAccessedAtMs = now;
        const forkedEnv = parentEntry.env.clone();
        const forkedId = crypto.randomUUID();
        episodes.set(forkedId, { id: forkedId, env: forkedEnv, createdAtMs: now, lastAccessedAtMs: now });
        const snap = forkedEnv.snapshot();
        const filesRecord: Record<string, string> = {};
        for (const f of snap.publicFiles) {
          filesRecord[f.path] = f.content;
        }
        sendJson(res, 201, {
          episode_id: forkedId,
          parent_episode_id: parentId,
          observation: {
            stepIndex: snap.stepIndex,
            actionType: "fork",
            ok: true,
            diagnostics: [],
            publicFiles: snap.publicFiles.map((f) => f.path),
            files: filesRecord,
            message: `Forked episode '${parentId}' -> '${forkedId}' at step ${snap.stepIndex}.`,
          },
          info: {
            env_id: snap.envId,
            seed: snap.seed,
            stepIndex: snap.stepIndex,
            done: snap.done,
            parent_episode_id: parentId,
          },
        });
        return;
      }

      const stepMatch = /^\/v1\/episodes\/([^/]+)\/step$/.exec(pathname);
      if (method === "POST" && stepMatch) {
        const epId = decodeURIComponent(stepMatch[1]!);
        const entry = episodes.get(epId);
        if (!entry) {
          sendJson(res, 404, { error: `Episode '${epId}' not found` });
          return;
        }
        entry.lastAccessedAtMs = Date.now();
        const body = await readJsonBody(req);
        const action = normalizeAction(body["action"] ?? body);
        const obs = await entry.env.step(action);
        const payload = toObservationPayload(entry.env, obs);
        sendJson(res, 200, {
          episode_id: epId,
          ...payload,
          trace: obs.done ? entry.env.toTraceJson() : undefined,
        });
        return;
      }

      const epMatch = /^\/v1\/episodes\/([^/]+)$/.exec(pathname);
      if (method === "DELETE" && epMatch) {
        const epId = decodeURIComponent(epMatch[1]!);
        const existed = episodes.delete(epId);
        sendJson(res, 200, { deleted: existed, episode_id: epId });
        return;
      }

      if (method === "POST" && pathname === "/v1/batch/verify") {
        const body = await readJsonBody(req);
        const envId = String(body["env_id"] ?? body["envId"] ?? "");
        const submissionsRaw = Array.isArray(body["submissions"]) ? body["submissions"] : [];
        if (!envId) {
          sendJson(res, 400, { error: "Missing required 'env_id'" });
          return;
        }

        const submissions = submissionsRaw.map((sub) => {
          const item = (typeof sub === "object" && sub !== null ? sub : {}) as Record<string, unknown>;
          const seed = Number(item["seed"] ?? 0);
          const filesObj =
            item["files"] && typeof item["files"] === "object" && !Array.isArray(item["files"])
              ? (item["files"] as Record<string, string>)
              : {};
          return {
            seed,
            files: filesObj,
            tenantId: String(body["tenant_id"] ?? "rlvr-batch"),
          };
        });

        const results = await pool.runBatchVerify(envId, submissions);
        sendJson(res, 200, { env_id: envId, results });
        return;
      }

      sendJson(res, 404, { error: `Unknown route ${method} ${pathname}` });
    } catch (err) {
      console.error("[rlvr-serve] Unhandled request error:", err);
      sendJson(res, 500, { error: "Internal server error" });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(requestedPort, host, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : requestedPort;

  const shutdown = async () => {
    await Promise.all([new Promise<void>((resolve) => server.close(() => resolve())), pool.shutdown()]);
  };

  return {
    server,
    host,
    port: actualPort,
    url: `http://${host}:${actualPort}`,
    pool,
    isolation,
    shutdown,
  };
}

export const RlvrServeCommand: CommandModule<{}, RlvrServeArgs> = {
  command: "rlvr-serve",
  describe: "Start headless HTTP RLVR evaluation daemon for Python Gymnasium/GRPO/veRL/TRL SDKs",
  builder: (yargs) =>
    yargs
      .option("host", {
        type: "string",
        default: "127.0.0.1",
        description: "Bind address for HTTP RLVR daemon",
      })
      .option("port", {
        type: "number",
        default: 8765,
        description: "Port to listen on (0 for ephemeral port)",
      })
      .option("env-dir", {
        type: "string",
        array: true,
        description: "Directory containing custom RLVR env.json/rubric.json or bundle.json packages",
      })
      .option("workers", {
        type: "number",
        defaultDescription: "min(4, max(1, cpus - 1))",
        description: "Number of isolated worker threads in the batch verification pool",
      })
      .option("max-jobs-per-worker", {
        type: "number",
        default: 500,
        description: "Recycle each worker thread after this many completed verification jobs",
      })
      .option("job-timeout-ms", {
        type: "number",
        default: 15000,
        description: "Hard wall-clock timeout in ms before terminating a worker job",
      })
      .option("isolation-trust", {
        type: "string",
        choices: ["trusted_local", "untrusted_wasm", "untrusted_native"] as const,
        default: "trusted_local" as const,
        description: "Workload trust tier validated against host isolation capabilities on startup",
      })
      .option("fail-closed", {
        type: "boolean",
        default: true,
        description: "Fail closed when the required isolation tier for --isolation-trust is unavailable",
      }),
  handler: async (args) => {
    const started = await startRlvrHttpServer({
      host: args.host,
      port: args.port,
      envDirs: args.envDir,
      workers: args.workers ?? Math.min(4, Math.max(1, os.cpus().length - 1)),
      maxJobsPerWorker: args.maxJobsPerWorker,
      jobTimeoutMs: args.jobTimeoutMs,
      isolationTrust: args.isolationTrust,
      failClosed: args.failClosed,
    });
    console.log(
      `[msx rlvr-serve] Listening on ${started.url} (${listRlvrEnvs().length} envs, ${started.pool.getStats().numWorkers} workers, isolation=${started.isolation.tier})`,
    );
    await new Promise<void>((resolve) => {
      const onSignal = () => {
        void started.shutdown().finally(() => resolve());
      };
      process.once("SIGINT", onSignal);
      process.once("SIGTERM", onSignal);
    });
  },
};
