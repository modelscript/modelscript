// SPDX-License-Identifier: AGPL-3.0-or-later

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  getOpenAiToolSchemas,
  getRlvrEnvSpec,
  listBenchmarkTasks,
  listPhysicalAiRlvrEnvs,
  listRlvrEnvs,
  RlvrEnvironment,
  type RlvrAction,
  type RlvrBenchmarkFilter,
  type RlvrSimulationConfig,
} from "@modelscript/rlvr-core";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import type { ServerContext } from "../types.js";
import { jsonToolResult, type JsonToolResult } from "./shared.js";

const DEFAULT_MAX_EPISODES = 256;
const DEFAULT_EPISODE_TTL_MS = 15 * 60 * 1000;

interface EpisodeSessionEntry {
  env: RlvrEnvironment;
  lastAccessedAt: number;
}

/**
 * Bounded LRU + TTL session store for active RLVR rollout environments.
 */
class RlvrEpisodeStore {
  private readonly sessions = new Map<string, EpisodeSessionEntry>();
  private readonly maxEpisodes: number;
  private readonly ttlMs: number;

  constructor(maxEpisodes = DEFAULT_MAX_EPISODES, ttlMs = DEFAULT_EPISODE_TTL_MS) {
    this.maxEpisodes = maxEpisodes;
    this.ttlMs = ttlMs;
  }

  private pruneExpired(now = Date.now()): void {
    for (const [id, entry] of this.sessions) {
      if (now - entry.lastAccessedAt > this.ttlMs) {
        this.sessions.delete(id);
      }
    }
  }

  create(env: RlvrEnvironment): string {
    const now = Date.now();
    this.pruneExpired(now);
    while (this.sessions.size >= this.maxEpisodes) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey === undefined) break;
      this.sessions.delete(oldestKey);
    }
    const episodeId = `rlvr_${randomUUID()}`;
    this.sessions.set(episodeId, { env, lastAccessedAt: now });
    return episodeId;
  }

  get(episodeId: string): RlvrEnvironment | undefined {
    const now = Date.now();
    this.pruneExpired(now);
    const entry = this.sessions.get(episodeId);
    if (!entry) return undefined;
    // Refresh LRU order and TTL timestamp on access.
    this.sessions.delete(episodeId);
    entry.lastAccessedAt = now;
    this.sessions.set(episodeId, entry);
    return entry.env;
  }

  delete(episodeId: string): boolean {
    this.pruneExpired();
    return this.sessions.delete(episodeId);
  }
}

function jsonResult<T extends Record<string, unknown>>(payload: T, isError = false): JsonToolResult<T> {
  return jsonToolResult(payload, isError);
}

function errorResult(message: string): JsonToolResult<{ error: string }> {
  return jsonResult({ error: message }, true);
}

const RlvrSimOptionsSchema = z.object({
  startTime: z.number().optional(),
  stopTime: z.number().optional(),
  step: z.number().optional(),
  solver: z.string().optional(),
});

const RlvrActionTypeSchema = z.enum([
  "read_file",
  "edit_file",
  "apply_patch",
  "check_diagnostics",
  "run_public_sim",
  "submit",
]);

const RlvrActionObjectSchema = z.object({
  type: RlvrActionTypeSchema,
  path: z.string().optional(),
  content: z.string().optional(),
  search: z.string().optional(),
  replace: z.string().optional(),
  patch: z.string().optional(),
  options: RlvrSimOptionsSchema.optional(),
  note: z.string().optional(),
});

interface StepInputFields {
  action?: z.infer<typeof RlvrActionObjectSchema> | undefined;
  type?: z.infer<typeof RlvrActionTypeSchema> | undefined;
  path?: string | undefined;
  content?: string | undefined;
  search?: string | undefined;
  replace?: string | undefined;
  patch?: string | undefined;
  options?: RlvrSimulationConfig | undefined;
  note?: string | undefined;
}

function resolveRlvrAction(input: StepInputFields): { ok: true; action: RlvrAction } | { ok: false; error: string } {
  const source = input.action ?? input;
  const actionType = source.type;
  if (!actionType) {
    return { ok: false, error: "Action 'type' is required (either top-level or inside 'action')." };
  }

  switch (actionType) {
    case "read_file":
      if (typeof source.path !== "string") {
        return { ok: false, error: "Action 'read_file' requires a string 'path'." };
      }
      return { ok: true, action: { type: "read_file", path: source.path } };
    case "edit_file":
      if (typeof source.path !== "string" || typeof source.content !== "string") {
        return { ok: false, error: "Action 'edit_file' requires string 'path' and 'content'." };
      }
      return { ok: true, action: { type: "edit_file", path: source.path, content: source.content } };
    case "apply_patch":
      if (typeof source.path !== "string") {
        return { ok: false, error: "Action 'apply_patch' requires a string 'path'." };
      }
      return {
        ok: true,
        action: {
          type: "apply_patch",
          path: source.path,
          search: source.search,
          replace: source.replace,
          patch: source.patch,
        },
      };
    case "check_diagnostics":
      return { ok: true, action: { type: "check_diagnostics", path: source.path } };
    case "run_public_sim":
      return { ok: true, action: { type: "run_public_sim", options: source.options } };
    case "submit":
      return { ok: true, action: { type: "submit", note: source.note } };
  }
}

/**
 * Registers Verifiable RLVR (Reinforcement Learning with Verifiable Rewards) MCP tools.
 * Provides sandboxed episode lifecycle management, benchmark discovery, isolated file
 * operations, tree-search forking, and sealed multi-gate rubric verification.
 */
export function registerRlvrTools(server: McpServer, _ctx: ServerContext): void {
  const episodes = new RlvrEpisodeStore(DEFAULT_MAX_EPISODES, DEFAULT_EPISODE_TTL_MS);

  server.tool(
    "rlvr_list_envs",
    "Lists all available RLVR environments (starter procedural families, Physical AI MuJoCo-WASM environments, and registered custom bundles).",
    {
      dialect: z
        .string()
        .optional()
        .describe("Optional engineering dialect filter (e.g., modelica, spice, scad, powergrid, mjcf)"),
    },
    async ({ dialect }) => {
      const merged = [...listRlvrEnvs()];
      const seen = new Set(merged.map((e) => e.id));
      for (const phys of listPhysicalAiRlvrEnvs()) {
        if (!seen.has(phys.id)) {
          merged.push(phys);
          seen.add(phys.id);
        }
      }
      const envs = dialect ? merged.filter((env) => env.dialect === dialect) : merged;
      return jsonResult({ count: envs.length, envs });
    },
  );

  server.tool(
    "rlvr_list_benchmarks",
    "Queries the 250-task deterministic RLVR benchmark suite filtered by split, difficulty, dialect, family, or envId with pagination.",
    {
      split: z.enum(["train", "val", "sealed_test"]).optional().describe("Dataset split filter"),
      difficulty: z.enum(["easy", "medium", "hard", "frontier"]).optional().describe("Task difficulty tier filter"),
      dialect: z.string().optional().describe("Engineering dialect filter (modelica, spice, scad, powergrid)"),
      family: z.string().optional().describe("Environment family identifier filter"),
      envId: z
        .string()
        .optional()
        .describe("Full environment identifier filter (e.g., modelscript/modelica-pid-control@1.0.0)"),
      limit: z.number().int().min(1).optional().describe("Maximum number of benchmark tasks to return"),
      offset: z.number().int().min(0).optional().describe("Zero-based pagination offset (default: 0)"),
    },
    async ({ split, difficulty, dialect, family, envId, limit, offset }) => {
      const filter: RlvrBenchmarkFilter = {
        split,
        difficulty,
        dialect,
        family,
        envId,
      };
      const matched = listBenchmarkTasks(filter);
      const start = Math.max(0, offset ?? 0);
      const tasks = limit !== undefined ? matched.slice(start, start + limit) : matched.slice(start);
      return jsonResult({
        total: matched.length,
        offset: start,
        count: tasks.length,
        tasks,
      });
    },
  );

  server.tool(
    "rlvr_create_episode",
    "Creates and resets a sandboxed RLVR environment episode, returning public workspace files (never hidden verification files), task prompt, initial observation, and OpenAI tool schemas.",
    {
      envId: z.string().describe("RLVR environment ID (e.g., modelscript/modelica-pid-control@1.0.0)"),
      seed: z.number().int().default(42).describe("Deterministic problem generation seed (default: 42)"),
      maxSteps: z.number().int().min(1).max(500).optional().describe("Optional override for maximum rollout steps"),
      tenantId: z.string().optional().describe("Optional caller/tenant identifier for sandbox attribution"),
    },
    async ({ envId, seed, maxSteps, tenantId }) => {
      try {
        const effectiveSeed = seed ?? 42;
        const spec = getRlvrEnvSpec(envId, effectiveSeed);
        if (maxSteps !== undefined) {
          spec.limits = { ...spec.limits, maxSteps };
        }
        const env = new RlvrEnvironment(spec, effectiveSeed, { tenantId });
        const observation = env.reset();
        const episodeId = episodes.create(env);
        const snap = env.snapshot();

        return jsonResult({
          episodeId,
          envId: spec.id,
          family: spec.family,
          title: spec.title,
          dialect: spec.dialect,
          seed: spec.seed,
          entryFile: spec.entryFile,
          maxSteps: spec.limits.maxSteps,
          prompt: spec.prompt,
          publicFiles: snap.publicFiles,
          observation,
          tools: getOpenAiToolSchemas(),
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.tool(
    "rlvr_step_episode",
    "Executes one RLVR agent action (read_file, edit_file, apply_patch, check_diagnostics, run_public_sim, or submit) on an active episode and returns the observation/verdict.",
    {
      episodeId: z.string().describe("Active episode ID returned by rlvr_create_episode or rlvr_fork_episode"),
      action: RlvrActionObjectSchema.optional().describe("Structured RLVR action object { type, ... }"),
      type: RlvrActionTypeSchema.optional().describe("Action type when providing flat tool arguments"),
      path: z.string().optional().describe("Workspace-relative public file path"),
      content: z.string().optional().describe("Complete replacement content for edit_file"),
      search: z.string().optional().describe("Exact search substring for apply_patch"),
      replace: z.string().optional().describe("Replacement substring for apply_patch"),
      patch: z.string().optional().describe("Unified diff patch for apply_patch"),
      options: RlvrSimOptionsSchema.optional().describe("Optional simulation settings for run_public_sim"),
      note: z.string().optional().describe("Optional submission summary note for submit"),
    },
    async ({ episodeId, action, type, path, content, search, replace, patch, options, note }) => {
      const env = episodes.get(episodeId);
      if (!env) {
        return errorResult(`RLVR episode '${episodeId}' not found or expired.`);
      }

      const resolved = resolveRlvrAction({ action, type, path, content, search, replace, patch, options, note });
      if (!resolved.ok) {
        return errorResult(resolved.error);
      }

      try {
        const observation = await env.step(resolved.action);
        return jsonResult({
          episodeId,
          ...observation,
        });
      } catch (err) {
        return errorResult(err instanceof Error ? err.message : String(err));
      }
    },
  );

  server.tool(
    "rlvr_fork_episode",
    "Forks an active RLVR episode via RlvrEnvironment.clone(), isolating branched edits from the parent episode for tree search or parallel rollouts.",
    {
      episodeId: z.string().describe("Active parent episode ID to fork"),
    },
    async ({ episodeId }) => {
      const parentEnv = episodes.get(episodeId);
      if (!parentEnv) {
        return errorResult(`RLVR episode '${episodeId}' not found or expired.`);
      }

      const forked = parentEnv.clone();
      const forkedEpisodeId = episodes.create(forked);
      const snapshot = forked.snapshot();
      return jsonResult({
        episodeId: forkedEpisodeId,
        parentEpisodeId: episodeId,
        snapshot,
      });
    },
  );

  server.tool(
    "rlvr_delete_episode",
    "Deletes an active RLVR episode from the in-memory session store to release resources.",
    {
      episodeId: z.string().describe("Episode ID to delete"),
    },
    async ({ episodeId }) => {
      const deleted = episodes.delete(episodeId);
      return jsonResult({ episodeId, deleted });
    },
  );
}
