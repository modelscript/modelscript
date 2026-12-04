// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * DiskANN memory query, incremental indexing, chunk curation, and compaction routes.
 */

import {
  validateMemoryShardCompatibility,
  type AiGovernancePolicy,
  type MemoryShardContract,
  type TenantScope,
} from "@modelscript/runtime";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import type { MemoryShardManifestDbRow } from "../../database/repositories/memory.js";
import { optionalAuth, requireAdmin, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import type { GitDiffFileChange, MemorySourceKind } from "../../services/diskann-memory.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { resolveCallerOrgId, safeJsonParse, type MemoryRouterContext } from "./memory-helpers.js";

const MEMORY_SHARD_PIN_SCHEMA = {
  type: "object",
  properties: {
    originNode: { type: "string", required: true },
    packageName: { type: "string", required: true },
    version: { type: "string", required: true },
    signerPubkey: { type: "string", required: true },
    gitSha: { type: "string" },
  },
} as const;

const MEMORY_SOURCE_KIND_ENUM = [
  "package-doc",
  "package-symbol",
  "owl2-axiom",
  "social-post",
  "rlhf-verified-fix",
] as const;

const TENANT_SCOPE_ENUM = ["public", "org", "project-private"] as const;

const MEMORY_MODALITY_ENUM = ["code", "cad", "wam", "ontology", "social"] as const;

const MEMORY_CHUNK_RESULT_SCHEMA = {
  type: "object",
  properties: {
    chunkId: { type: "string", required: true },
    sourceKind: { type: "string", enum: MEMORY_SOURCE_KIND_ENUM, required: true },
    sourceUri: { type: "string", required: true },
    originNode: { type: "string" },
    packageName: { type: "string" },
    packageVersion: { type: "string" },
    dialect: { type: "string" },
    score: { type: "number", required: true },
    content: { type: "string", required: true },
    formalVerified: { type: "boolean", required: true },
    symbolTags: { type: "array", required: true, items: { type: "string" } },
  },
} as const;

const MEMORY_CHUNK_LIST_ITEM_SCHEMA = {
  type: "object",
  properties: {
    chunkId: { type: "string", required: true },
    sourceKind: { type: "string", enum: MEMORY_SOURCE_KIND_ENUM, required: true },
    sourceUri: { type: "string", required: true },
    packageName: { type: "string", required: true, nullable: true },
    packageVersion: { type: "string", required: true, nullable: true },
    dialect: { type: "string", required: true },
    tenantScope: { type: "string", enum: TENANT_SCOPE_ENUM, required: true },
    formalVerified: { type: "boolean", required: true },
    isQuarantined: { type: "boolean", required: true },
    embeddingModelId: { type: "string", required: true },
    modalityKind: { type: "string", enum: MEMORY_MODALITY_ENUM, required: true },
    authorUserId: { type: "number", required: true, nullable: true },
    symbolTags: { type: "array", required: true, items: { type: "string" } },
    contentPreview: { type: "string", required: true },
    independentReproductions: { type: "number", required: true },
  },
} as const;

const COMPATIBLE_SHARD_SCHEMA = {
  type: "object",
  properties: {
    shardId: { type: "string", required: true },
    packageName: { type: "string", required: true },
    version: { type: "string", required: true },
    originNode: { type: "string", required: true },
    embedderId: { type: "string", required: true },
  },
} as const;

const INCOMPATIBLE_SHARD_SCHEMA = {
  type: "object",
  properties: {
    shardId: { type: "string", required: true },
    packageName: { type: "string", required: true },
    version: { type: "string", required: true },
    originNode: { type: "string", required: true },
    signerPubkey: { type: "string", required: true },
    reasons: { type: "array", required: true, items: { type: "string" } },
  },
} as const;

export function createQueryAndIndexingRouter(ctx: MemoryRouterContext): Router {
  const router = createRouter();
  const { database, diskann } = ctx;

  /**
   * POST /api/v1/memory/query
   * Dual-mode DiskANN retrieval (latent vector q = Normalize(W_q h_t + b_q) or hybrid text+semver pins).
   * Enforces `validateMemoryShardCompatibility` whenever registered `memory-shard` manifests carry a
   * `memoryContract` or the request supplies `embedderId`, `embedderHash`, or `memoryPins`.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/memory",
      path: "/query",
      summary: "Query DiskANN engineering memory",
      description:
        "Dual-mode DiskANN retrieval (latent projection vector or hybrid text + semver package pins) with memory-shard compatibility enforcement.",
      tags: ["memory"],
      middleware: [optionalAuth],
      body: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["latent", "hybrid"] as const },
          latentVector: { type: "array", items: { type: "number" } },
          embedderId: { type: "string" },
          embedderHash: { type: "string" },
          textQuery: { type: "string" },
          packagePins: { type: "object", properties: {}, additionalProperties: { type: "string" } },
          memoryPins: { type: "array", items: MEMORY_SHARD_PIN_SCHEMA },
          dialects: { type: "array", items: { type: "string" } },
          includeSocialPosts: { type: "boolean" },
          topK: { type: "number" },
          tenantScope: { type: "string", enum: TENANT_SCOPE_ENUM },
        },
      } as const,
      responses: {
        200: {
          description: "DiskANN query results",
          schema: {
            type: "object",
            properties: {
              backend: { type: "string", enum: ["diskann"] as const, required: true },
              embedderId: { type: "string" },
              latencyMs: { type: "number", required: true },
              chunks: { type: "array", required: true, items: MEMORY_CHUNK_RESULT_SCHEMA },
              shardCompatibility: {
                type: "object",
                properties: {
                  compatibleShards: { type: "array", required: true, items: COMPATIBLE_SHARD_SCHEMA },
                  incompatibleShards: { type: "array", required: true, items: INCOMPATIBLE_SHARD_SCHEMA },
                },
              },
            },
          } as const,
        },
      },
    },
    async ({ req, res, body, send }) => {
      try {
        const safeBody = body ?? {};
        const mode = safeBody.mode === "latent" ? "latent" : "hybrid";
        if (mode === "latent" && (!Array.isArray(safeBody.latentVector) || safeBody.latentVector.length === 0)) {
          res.status(400).json({ error: "latentVector array is required when mode === 'latent'." });
          return;
        }
        if (mode === "hybrid" && (typeof safeBody.textQuery !== "string" || !safeBody.textQuery.trim())) {
          res.status(400).json({ error: "textQuery string is required when mode === 'hybrid'." });
          return;
        }

        const hasContractParams = Boolean(
          safeBody.embedderId ||
          safeBody.embedderHash ||
          (Array.isArray(safeBody.memoryPins) && safeBody.memoryPins.length > 0),
        );

        const registeredShards = database.memory.listMemoryShardManifests();

        const shardsWithContracts = registeredShards
          .map((row) => ({
            row,
            memoryContract: safeJsonParse<MemoryShardContract | null>(row.memory_contract_json, null),
            aiGovernance: safeJsonParse<AiGovernancePolicy>(row.ai_governance_json, {
              allowRag: true,
              allowPretrain: false,
              allowPosttrain: false,
              tenantScope: row.tenant_scope,
            }),
          }))
          .filter(
            (
              entry,
            ): entry is {
              row: MemoryShardManifestDbRow;
              memoryContract: MemoryShardContract;
              aiGovernance: AiGovernancePolicy;
            } => Boolean(entry.memoryContract && typeof entry.memoryContract.embedderId === "string"),
          );

        const compatibleShards: {
          shardId: string;
          packageName: string;
          version: string;
          originNode: string;
          embedderId: string;
        }[] = [];
        const incompatibleShards: {
          shardId: string;
          packageName: string;
          version: string;
          originNode: string;
          signerPubkey: string;
          reasons: string[];
        }[] = [];

        const shouldEnforceCompatibility = hasContractParams || (shardsWithContracts.length > 0 && mode === "latent");

        if (shouldEnforceCompatibility) {
          if (
            shardsWithContracts.length === 0 &&
            Array.isArray(safeBody.memoryPins) &&
            safeBody.memoryPins.length > 0
          ) {
            res.status(400).json({
              error: "No registered memory shard matches the requested memoryPins.",
              reasons: ["No registered memory-shard manifests are available to satisfy memoryPins."],
              incompatibleShards: [],
            });
            return;
          }

          for (const entry of shardsWithContracts) {
            const check = validateMemoryShardCompatibility(
              {
                mode,
                embedderId: safeBody.embedderId,
                embedderHash: safeBody.embedderHash,
                latentVector: safeBody.latentVector,
                memoryPins: safeBody.memoryPins,
              },
              {
                originNode: entry.row.origin_node,
                packageName: entry.row.recipe_name,
                signerPubkey: entry.row.signer_pubkey,
                aiGovernance: entry.aiGovernance,
                memoryContract: entry.memoryContract,
              },
            );
            if (check.compatible) {
              compatibleShards.push({
                shardId: entry.row.shard_id,
                packageName: entry.row.recipe_name,
                version: entry.row.recipe_version,
                originNode: entry.row.origin_node,
                embedderId: entry.memoryContract.embedderId,
              });
            } else {
              incompatibleShards.push({
                shardId: entry.row.shard_id,
                packageName: entry.row.recipe_name,
                version: entry.row.recipe_version,
                originNode: entry.row.origin_node,
                signerPubkey: entry.row.signer_pubkey,
                reasons: check.reasons,
              });
            }
          }

          if (shardsWithContracts.length > 0 && compatibleShards.length === 0) {
            const allReasons = incompatibleShards.flatMap((s) => s.reasons);
            res.status(400).json({
              error: "Memory query is incompatible with all registered memory shards.",
              reasons: allReasons,
              incompatibleShards,
            });
            return;
          }
        }

        const response = await diskann.queryAsync(
          {
            mode,
            latentVector: safeBody.latentVector,
            embedderId: safeBody.embedderId,
            embedderHash: safeBody.embedderHash,
            textQuery: safeBody.textQuery,
            packagePins: safeBody.packagePins,
            memoryPins: safeBody.memoryPins,
            dialects: safeBody.dialects,
            includeSocialPosts: safeBody.includeSocialPosts,
            topK: safeBody.topK,
            tenantScope: safeBody.tenantScope,
          },
          {
            userId: req.user?.id,
            orgId: resolveCallerOrgId(req),
          },
        );

        // Filter out chunks belonging exclusively to incompatible memory shards
        let filteredChunks = response.chunks;
        if (incompatibleShards.length > 0) {
          const compatiblePkgNames = new Set(compatibleShards.map((s) => s.packageName));
          const blockedPkgNames = new Set(
            incompatibleShards.map((s) => s.packageName).filter((name) => !compatiblePkgNames.has(name)),
          );
          if (blockedPkgNames.size > 0) {
            filteredChunks = response.chunks.filter(
              (chunk) => !chunk.packageName || !blockedPkgNames.has(chunk.packageName),
            );
          }
        }

        send(200, {
          ...response,
          ...(safeBody.embedderId ? { embedderId: safeBody.embedderId } : {}),
          chunks: filteredChunks,
          ...(shouldEnforceCompatibility && shardsWithContracts.length > 0
            ? {
                shardCompatibility: {
                  compatibleShards,
                  incompatibleShards,
                },
              }
            : {}),
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to query DiskANN memory") });
      }
    },
  );

  /**
   * POST /api/v1/memory/index/git-diff
   * Incrementally indexes added/modified files and removes deleted files from DiskANN.
   */
  router.post("/index/git-diff", requireAuth, (req: Request, res: Response) => {
    try {
      const body = req.body as {
        packageName?: string | undefined;
        packageVersion?: string | undefined;
        gitSha?: string | undefined;
        tenantScope?: TenantScope | undefined;
        orgId?: number | null | undefined;
        formalVerified?: boolean | undefined;
        aiGovernance?: AiGovernancePolicy | undefined;
        changes?: GitDiffFileChange[] | undefined;
      };

      if (body.aiGovernance?.allowRag === false) {
        return res.json({
          skipped: true,
          reason: "aiGovernance.allowRag is false",
          indexedChunks: 0,
          deletedChunks: 0,
        });
      }
      if (!Array.isArray(body.changes) || body.changes.length === 0) {
        return res.status(400).json({ error: "changes array is required." });
      }

      const result = diskann.indexGitDiff({
        packageName: body.packageName,
        packageVersion: body.packageVersion,
        gitSha: body.gitSha,
        tenantScope: body.tenantScope ?? body.aiGovernance?.tenantScope ?? "public",
        orgId: body.orgId ?? resolveCallerOrgId(req),
        formalVerified: body.formalVerified ?? false,
        changes: body.changes,
      });
      return res.json({ success: true, backend: "diskann", ...result });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to index git diff into DiskANN") });
    }
  });

  /**
   * POST /api/v1/memory/index/social
   * Indexes verified social posts, engineering threads, or RLHF Fix-It solutions into DiskANN.
   */
  router.post("/index/social", requireAuth, (req: Request, res: Response) => {
    try {
      const body = req.body as {
        sourceKind?: "social-post" | "rlhf-verified-fix" | undefined;
        sourceUri?: string | undefined;
        dialect?: string | undefined;
        content?: string | undefined;
        symbolTags?: string[] | undefined;
        formalVerified?: boolean | undefined;
        tenantScope?: TenantScope | undefined;
        orgId?: number | null | undefined;
        embedding?: number[] | undefined;
      };

      if (typeof body.content !== "string" || !body.content.trim()) {
        return res.status(400).json({ error: "content is required." });
      }
      const sourceKind: MemorySourceKind =
        body.sourceKind === "rlhf-verified-fix" ? "rlhf-verified-fix" : "social-post";
      const sourceUri =
        typeof body.sourceUri === "string" && body.sourceUri.trim()
          ? body.sourceUri.trim()
          : `social://post/${Date.now()}`;

      const chunkId = diskann.upsertChunk({
        sourceKind,
        sourceUri,
        dialect: body.dialect ?? "markdown",
        content: body.content,
        symbolTags: body.symbolTags,
        formalVerified: body.formalVerified ?? sourceKind === "rlhf-verified-fix",
        tenantScope: body.tenantScope ?? "public",
        orgId: body.orgId ?? resolveCallerOrgId(req),
        authorUserId: req.user!.id,
        embedding: body.embedding,
      });

      return res.status(201).json({ success: true, backend: "diskann", chunkId, sourceUri });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to index social content into DiskANN") });
    }
  });

  /**
   * GET /api/v1/memory/stats
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/memory",
      path: "/stats",
      summary: "Get DiskANN memory storage statistics",
      tags: ["memory"],
      middleware: [optionalAuth],
      responses: {
        200: {
          description: "DiskANN memory storage telemetry",
          schema: {
            type: "object",
            properties: {
              backend: { type: "string", enum: ["diskann"] as const, required: true },
              vectorDim: { type: "number", required: true },
              activeEmbeddingModelId: { type: "string", required: true },
              totalChunks: { type: "number", required: true },
              quarantinedChunks: { type: "number", required: true },
              formalVerifiedChunks: { type: "number", required: true },
              ramInt8Bytes: { type: "number", required: true },
              nvmeFp32Bytes: { type: "number", required: true },
              deadSlotBytes: { type: "number", required: true },
              maxVamanaDegree: { type: "number", required: true },
              bySourceKind: {
                type: "object",
                properties: {},
                additionalProperties: { type: "number" },
                required: true,
              },
              byModality: { type: "object", properties: {}, additionalProperties: { type: "number" }, required: true },
              byEmbeddingModel: {
                type: "object",
                properties: {},
                additionalProperties: { type: "number" },
                required: true,
              },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        send(200, diskann.getStats());
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch DiskANN stats") });
      }
    },
  );

  /**
   * GET /api/v1/memory/chunks
   * Lists DiskANN memory chunks with optional filters for curation, quarantine auditing, and search.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/memory",
      path: "/chunks",
      summary: "List DiskANN memory chunks",
      tags: ["memory"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          sourceKind: { type: "string" },
          dialect: { type: "string" },
          modalityKind: { type: "string" },
          embeddingModelId: { type: "string" },
          search: { type: "string" },
          formalVerified: { type: "boolean" },
          isQuarantined: { type: "boolean" },
          limit: { type: "number" },
          offset: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "Paginated DiskANN memory chunks",
          schema: {
            type: "object",
            properties: {
              chunks: { type: "array", required: true, items: MEMORY_CHUNK_LIST_ITEM_SCHEMA },
              total: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const sourceKind = typeof query.sourceKind === "string" ? query.sourceKind.trim() : undefined;
        const dialect = typeof query.dialect === "string" ? query.dialect.trim() : undefined;
        const modalityKind = typeof query.modalityKind === "string" ? query.modalityKind.trim() : undefined;
        const embeddingModelId = typeof query.embeddingModelId === "string" ? query.embeddingModelId.trim() : undefined;
        const search = typeof query.search === "string" ? query.search.trim() : undefined;
        const formalVerified = query.formalVerified;
        const isQuarantined = query.isQuarantined;
        const limit = query.limit || 50;
        const offset = query.offset || 0;

        const result = diskann.listChunks({
          sourceKind,
          dialect,
          modalityKind,
          formalVerified,
          isQuarantined,
          embeddingModelId,
          search,
          limit,
          offset,
        });
        send(200, result);
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list DiskANN memory chunks") });
      }
    },
  );

  function isAdminCaller(req: Request): boolean {
    return Boolean(
      req.user && (req.user.role === "admin" || req.user.accountType === "admin" || req.user.account_type === "admin"),
    );
  }

  /**
   * POST /api/v1/memory/chunks/:chunkId/quarantine
   * Quarantines or restores a DiskANN memory chunk so it is immediately excluded from RAG retrieval.
   */
  router.post("/chunks/:chunkId/quarantine", requireAuth, (req: Request, res: Response) => {
    try {
      const chunkId = String(req.params["chunkId"] ?? "").trim();
      if (!chunkId) return res.status(400).json({ error: "chunkId is required." });

      const chunkRow = database.db
        .prepare(`SELECT author_user_id FROM memory_chunks WHERE chunk_id = ?`)
        .get(chunkId) as { author_user_id: number | null } | undefined;
      if (!chunkRow) {
        return res.status(404).json({ error: "Memory chunk not found." });
      }
      if (!isAdminCaller(req) && chunkRow.author_user_id !== req.user!.id) {
        return res.status(403).json({
          error: "Forbidden: only the chunk owner or an administrator can quarantine this chunk.",
        });
      }

      const quarantined = (req.body as { quarantined?: boolean } | undefined)?.quarantined !== false;
      const updated = diskann.setChunkQuarantined(chunkId, quarantined);
      if (!updated) {
        return res.status(404).json({ error: "Memory chunk not found." });
      }
      return res.json({ success: true, chunkId, isQuarantined: quarantined });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to update chunk quarantine state") });
    }
  });

  /**
   * DELETE /api/v1/memory/chunks/:chunkId
   * Deletes or tombstones a DiskANN memory chunk.
   */
  router.delete("/chunks/:chunkId", requireAuth, (req: Request, res: Response) => {
    try {
      const chunkId = String(req.params["chunkId"] ?? "").trim();
      if (!chunkId) return res.status(400).json({ error: "chunkId is required." });

      const chunkRow = database.db
        .prepare(`SELECT author_user_id FROM memory_chunks WHERE chunk_id = ?`)
        .get(chunkId) as { author_user_id: number | null } | undefined;
      if (!chunkRow) {
        return res.status(404).json({ error: "Memory chunk not found." });
      }
      if (!isAdminCaller(req) && chunkRow.author_user_id !== req.user!.id) {
        return res.status(403).json({
          error: "Forbidden: only the chunk owner or an administrator can delete this chunk.",
        });
      }

      const hardDelete = req.query["hard"] !== "false";
      const deleted = diskann.deleteChunk(chunkId, hardDelete);
      if (!deleted) {
        return res.status(404).json({ error: "Memory chunk not found." });
      }
      return res.json({ success: true, chunkId, deleted: true, hardDelete });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to delete memory chunk") });
    }
  });

  /**
   * POST /api/v1/memory/compact
   * Compacts `diskann_vectors.f32`, purges tombstones, deduplicates content hashes, and rebuilds Vamana edges.
   */
  router.post("/compact", requireAdmin, (_req: Request, res: Response) => {
    try {
      const result = diskann.compactIndex();
      return res.json({ success: true, backend: "diskann", ...result });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to compact DiskANN index") });
    }
  });

  return router;
}
