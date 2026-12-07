// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dynamic-m dataset shard compilation, memory-shard manifest registration,
 * shard listing, and HTTP Range streaming routes for `/api/v1/memory`.
 */

import type { AiGovernancePolicy, MemoryShardContract } from "@modelscript/runtime";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ExtendedDatasetKind } from "../../database/repositories/memory.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { compileDatasetShards, type RawDatasetFileInput } from "../../services/dataset-compiler.js";
import { getDefaultDatasetSigningKeyPair } from "../../services/federated-diskann.js";
import { canonicalizeJson } from "../../services/git-sync/jcs.js";
import { publicErrorMessage } from "../../util/http-error.js";
import {
  canAccessPrivateScope,
  resolveCallerOrgId,
  safeJsonParse,
  type MemoryRouterContext,
} from "./memory-helpers.js";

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

const MEMORY_SHARD_CONTRACT_SCHEMA = {
  type: "object",
  properties: {
    embedderId: { type: "string", required: true },
    embedderHash: { type: "string", required: true },
    dimension: { type: "number", required: true },
    quantization: { type: "string", enum: ["int8-diskann", "pq-diskann", "fp16-diskann"] as const, required: true },
    sourcePackages: { type: "array", required: true, items: MEMORY_SHARD_PIN_SCHEMA },
  },
} as const;

const DATASET_SHARD_LIST_ITEM_SCHEMA = {
  type: "object",
  properties: {
    shardId: { type: "string", required: true },
    recipeName: { type: "string", required: true },
    recipeVersion: { type: "string", required: true },
    datasetKind: {
      type: "string",
      enum: ["dataset-pretrain", "dataset-posttrain", "training-recipe", "memory-shard"] as const,
      required: true,
    },
    dialect: { type: "string", required: true },
    mMin: { type: "number", required: true },
    mMax: { type: "number", required: true },
    exampleCount: { type: "number", required: true },
    byteSize: { type: "number", required: true },
    tenantScope: { type: "string", enum: ["public", "org", "project-private"] as const, required: true },
    spaceId: { type: "string", nullable: true },
    originNode: { type: "string" },
    signerPubkey: { type: "string" },
    memoryContract: { ...MEMORY_SHARD_CONTRACT_SCHEMA, nullable: true },
    provenance: { type: "object", properties: {}, additionalProperties: true, required: true },
    downloadUrl: { type: "string", required: true },
    createdAt: { type: "string", required: true },
  },
} as const;

export function createDatasetsAndShardsRouter(ctx: MemoryRouterContext): Router {
  const router = createRouter();
  const { database, mlStorageDir, diskann, federated } = ctx;

  /**
   * POST /api/v1/memory/datasets/compile
   * Compiles raw files into deterministic, m_init-bucketed 4-column dataset shards,
   * or registers a `memory-shard` manifest with its `MemoryShardContract` and indexes its files into DiskANN.
   */
  router.post("/datasets/compile", requireAuth, (req: Request, res: Response) => {
    try {
      const body = req.body as {
        recipeName?: string | undefined;
        recipeVersion?: string | undefined;
        datasetKind?: ExtendedDatasetKind | undefined;
        files?: RawDatasetFileInput[] | undefined;
        aiGovernance?: AiGovernancePolicy | undefined;
        requireFormalPass?: boolean | undefined;
        examplesPerShard?: number | undefined;
        mCap?: number | undefined;
        sourceLockfile?: Record<string, string> | undefined;
        applyOverlayPatches?: boolean | undefined;
        /** Memory-shard specific contract & provenance fields */
        memoryContract?: MemoryShardContract | undefined;
        originNode?: string | undefined;
        signerPubkey?: string | undefined;
        /** Training-recipe leaderboard & domain benchmark metadata */
        domain?: string | undefined;
        parameterScale?: string | undefined;
        targetModel?: { baseModel?: string; parameterScale?: string; mode?: string } | undefined;
        benchmarkMetrics?:
          | {
              passAt1?: number | undefined;
              gate1To4PassRate?: number | undefined;
              memoryHitRate?: number | undefined;
              medianLatencyMs?: number | undefined;
              evaluationSuite?: string | undefined;
            }
          | undefined;
        passAt1?: number | undefined;
        gate1To4PassRate?: number | undefined;
        releaseId?: string | undefined;
        spaceId?: string | undefined;
      };

      if (typeof body.recipeName !== "string" || !body.recipeName.trim()) {
        return res.status(400).json({ error: "recipeName is required." });
      }
      const recipeName = body.recipeName.trim();
      const recipeVersion = (typeof body.recipeVersion === "string" && body.recipeVersion.trim()) || "0.1.0";
      const datasetKind: ExtendedDatasetKind = body.datasetKind ?? "training-recipe";
      const spaceId = typeof body.spaceId === "string" && body.spaceId.trim() ? body.spaceId.trim() : undefined;

      if (datasetKind === "memory-shard") {
        const governance: AiGovernancePolicy = body.aiGovernance ?? {
          allowRag: true,
          allowPretrain: false,
          allowPosttrain: false,
          tenantScope: "public",
        };
        if (!governance.allowRag) {
          return res
            .status(403)
            .json({ error: `Governance policy blocks memory-shard registration for '${recipeName}'.` });
        }

        const memoryContract: MemoryShardContract = body.memoryContract ?? {
          embedderId: "modelscript-embed-v1",
          embedderHash: "sha256:deterministic-256",
          dimension: 256,
          quantization: "int8-diskann",
          sourcePackages: [],
        };
        if (
          typeof memoryContract.embedderId !== "string" ||
          !memoryContract.embedderId.trim() ||
          typeof memoryContract.embedderHash !== "string" ||
          !memoryContract.embedderHash.trim() ||
          typeof memoryContract.dimension !== "number" ||
          memoryContract.dimension <= 0
        ) {
          return res.status(400).json({
            error: "memoryContract must include non-empty embedderId, embedderHash, and positive dimension.",
          });
        }

        const originNode =
          (typeof body.originNode === "string" && body.originNode.trim()) || federated.getLocalInstanceId();
        const signerPubkey =
          (typeof body.signerPubkey === "string" && body.signerPubkey.trim()) ||
          getDefaultDatasetSigningKeyPair().publicKeyMultibase;
        const files = Array.isArray(body.files) ? body.files : [];

        let indexedChunks = 0;
        let totalBytes = 0;
        if (files.length > 0) {
          const diffRes = diskann.indexGitDiff({
            packageName: recipeName,
            packageVersion: recipeVersion,
            tenantScope: governance.tenantScope,
            orgId: resolveCallerOrgId(req),
            formalVerified: true,
            changes: files.map((f) => {
              totalBytes += Buffer.byteLength(f.source ?? "", "utf8");
              return {
                path: f.uri,
                status: "M" as const,
                content: f.source,
                dialect: f.dialect,
              };
            }),
          });
          indexedChunks = diffRes.indexedChunks;
        }

        const uniqueDialects = Array.from(new Set(files.map((f) => f.dialect).filter(Boolean)));
        const dialect = uniqueDialects.length === 1 ? uniqueDialects[0]! : body.domain?.trim() || "polyglot";
        const shardId = crypto
          .createHash("sha256")
          .update(
            canonicalizeJson({
              datasetKind: "memory-shard",
              recipeName,
              recipeVersion,
              originNode,
              signerPubkey,
              memoryContract,
              fileUris: files.map((f) => f.uri).sort(),
            }),
            "utf8",
          )
          .digest("hex");

        const provenance = {
          compilerVersion: "modelscript-memory-shard-v1",
          memoryBackend: "diskann",
          releaseId: body.releaseId ?? `${recipeName}@${recipeVersion}`,
          originNode,
          signerPubkey,
          memoryContract,
          sourceLockfile: body.sourceLockfile ?? {},
          aiGovernance: governance,
          independentReproductions: 0,
          ...(spaceId ? { spaceId } : {}),
        };

        database.memory.upsertMemoryShardManifest({
          shardId,
          recipeName,
          recipeVersion,
          dialect,
          originNode,
          signerPubkey,
          memoryContractJson: JSON.stringify(memoryContract),
          aiGovernanceJson: JSON.stringify(governance),
          exampleCount: files.length,
          byteSize: totalBytes,
          tenantScope: governance.tenantScope,
          spaceId: spaceId ?? null,
          provenanceJson: JSON.stringify(provenance),
        });

        return res.status(201).json({
          recipeName,
          recipeVersion,
          datasetKind: "memory-shard",
          shardId,
          originNode,
          signerPubkey,
          memoryContract,
          indexedChunks,
          totalInputFiles: files.length,
          ...(spaceId ? { spaceId } : {}),
          shards: [
            {
              shardId,
              recipeName,
              recipeVersion,
              datasetKind: "memory-shard",
              dialect,
              originNode,
              signerPubkey,
              memoryContract,
              exampleCount: files.length,
              byteSize: totalBytes,
              ...(spaceId ? { spaceId } : {}),
              provenance,
            },
          ],
        });
      }

      if (!Array.isArray(body.files) || body.files.length === 0) {
        return res.status(400).json({ error: "files array is required." });
      }

      const result = compileDatasetShards(database, mlStorageDir, {
        recipeName,
        recipeVersion,
        datasetKind,
        files: body.files,
        aiGovernance: body.aiGovernance,
        requireFormalPass: body.requireFormalPass,
        examplesPerShard: body.examplesPerShard,
        mCap: body.mCap,
        sourceLockfile: body.sourceLockfile,
        applyOverlayPatches: body.applyOverlayPatches,
      });

      // Enrich compiled shard provenance with domain, parameterScale, and benchmarkMetrics for leaderboards
      const passAt1 =
        typeof body.benchmarkMetrics?.passAt1 === "number"
          ? body.benchmarkMetrics.passAt1
          : typeof body.passAt1 === "number"
            ? body.passAt1
            : undefined;
      const gate1To4PassRate =
        typeof body.benchmarkMetrics?.gate1To4PassRate === "number"
          ? body.benchmarkMetrics.gate1To4PassRate
          : typeof body.gate1To4PassRate === "number"
            ? body.gate1To4PassRate
            : result.totalInputFiles > 0
              ? Number((result.verifiedExamples / result.totalInputFiles).toFixed(6))
              : 1;
      const resolvedScale = body.parameterScale ?? body.targetModel?.parameterScale ?? "1.5B";
      const resolvedReleaseId = body.releaseId ?? `${recipeName}@${recipeVersion}`;

      for (const shard of result.shards) {
        const enriched = {
          ...shard.provenance,
          releaseId: resolvedReleaseId,
          ...(spaceId ? { spaceId } : {}),
          ...(body.domain ? { domain: body.domain.trim().toLowerCase() } : {}),
          parameterScale: resolvedScale,
          ...(body.targetModel ? { targetModel: body.targetModel } : {}),
          benchmarkMetrics: {
            ...(body.benchmarkMetrics ?? {}),
            ...(passAt1 !== undefined ? { passAt1 } : {}),
            gate1To4PassRate,
          },
          verifiedExamples: result.verifiedExamples,
          totalInputFiles: result.totalInputFiles,
          independentReproductions: 0,
        };
        shard.provenance = enriched;
        database.memory.updateCompiledDatasetShardProvenance(shard.shardId, JSON.stringify(enriched));
        if (spaceId) {
          database.memory.updateCompiledDatasetShardSpaceId(shard.shardId, spaceId);
          (shard as unknown as Record<string, unknown>)["spaceId"] = spaceId;
        }
      }

      return res.status(201).json({
        ...result,
        ...(spaceId ? { spaceId } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Governance policy blocks")) {
        return res.status(403).json({ error: msg });
      }
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to compile dataset shards") });
    }
  });

  const listShardsForQuery = (
    req: Request,
    query: {
      recipeName?: string | undefined;
      dialect?: string | undefined;
      datasetKind?: string | undefined;
      includePrivate?: boolean | undefined;
      spaceId?: string | undefined;
    },
  ) => {
    const recipeName = typeof query.recipeName === "string" ? query.recipeName.trim() : undefined;
    const dialect = typeof query.dialect === "string" ? query.dialect.trim().toLowerCase() : undefined;
    const datasetKind = typeof query.datasetKind === "string" ? query.datasetKind.trim() : undefined;
    const spaceId = typeof query.spaceId === "string" && query.spaceId.trim() ? query.spaceId.trim() : undefined;

    const includePrivate = canAccessPrivateScope(database, req) && query.includePrivate === true;

    const datasetShards =
      datasetKind === "memory-shard"
        ? []
        : database.memory
            .listCompiledDatasetShards({
              includePrivate,
              recipeName,
              dialect,
              datasetKind,
              spaceId,
            })
            .map((r) => ({
              shardId: r.shard_id,
              recipeName: r.recipe_name,
              recipeVersion: r.recipe_version,
              datasetKind: r.dataset_kind,
              dialect: r.dialect,
              mMin: r.m_min,
              mMax: r.m_max,
              exampleCount: r.example_count,
              byteSize: r.byte_size,
              tenantScope: r.tenant_scope,
              spaceId: r.space_id ?? null,
              provenance: safeJsonParse<Record<string, unknown>>(r.provenance_json, {}),
              downloadUrl: `/api/v1/memory/datasets/shards/${r.shard_id}`,
              createdAt: r.created_at,
            }));

    const memoryShards =
      datasetKind && datasetKind !== "memory-shard"
        ? []
        : database.memory
            .listMemoryShardManifests({
              includePrivate,
              recipeName,
              dialect,
              spaceId,
            })
            .map((r) => ({
              shardId: r.shard_id,
              recipeName: r.recipe_name,
              recipeVersion: r.recipe_version,
              datasetKind: r.dataset_kind,
              dialect: r.dialect,
              mMin: 0,
              mMax: 0,
              exampleCount: r.example_count,
              byteSize: r.byte_size,
              tenantScope: r.tenant_scope,
              spaceId: r.space_id ?? null,
              originNode: r.origin_node,
              signerPubkey: r.signer_pubkey,
              memoryContract: safeJsonParse<MemoryShardContract | null>(r.memory_contract_json, null),
              provenance: safeJsonParse<Record<string, unknown>>(r.provenance_json, {}),
              downloadUrl: `/api/v1/memory/datasets/shards/${r.shard_id}`,
              createdAt: r.created_at,
            }));

    const shards = [...datasetShards, ...memoryShards];
    return { shards, total: shards.length };
  };

  /**
   * GET /api/v1/memory/datasets/shards
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/memory",
      path: "/datasets/shards",
      summary: "List compiled dataset shards and memory-shard manifests",
      tags: ["memory"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          recipeName: { type: "string" },
          dialect: { type: "string" },
          datasetKind: { type: "string" },
          includePrivate: { type: "boolean" },
          spaceId: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "List of compiled dataset shards and memory-shard manifests",
          schema: {
            type: "object",
            properties: {
              shards: { type: "array", required: true, items: DATASET_SHARD_LIST_ITEM_SCHEMA },
              total: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      try {
        send(200, listShardsForQuery(req, query));
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list dataset shards") });
      }
    },
  );

  /**
   * GET /api/v1/memory/datasets
   * Alias listing compiled dataset shards and memory-shard manifests with optional `?spaceId=` filtering.
   */
  router.get("/datasets", optionalAuth, (req: Request, res: Response) => {
    try {
      const includePrivateRaw = req.query["includePrivate"];
      const payload = listShardsForQuery(req, {
        recipeName: typeof req.query["recipeName"] === "string" ? req.query["recipeName"] : undefined,
        dialect: typeof req.query["dialect"] === "string" ? req.query["dialect"] : undefined,
        datasetKind: typeof req.query["datasetKind"] === "string" ? req.query["datasetKind"] : undefined,
        spaceId: typeof req.query["spaceId"] === "string" ? req.query["spaceId"] : undefined,
        includePrivate: includePrivateRaw === "true" || includePrivateRaw === "1",
      });
      return res.json(payload);
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to list datasets") });
    }
  });

  /**
   * GET /api/v1/memory/datasets/shards/:shardId
   * Streams compiled shard with HTTP `Range` support (206 Partial Content) for Browser OPFS DataLoaders.
   */
  router.get("/datasets/shards/:shardId", optionalAuth, (req: Request, res: Response) => {
    try {
      const shardId = String(req.params["shardId"] ?? "").trim();
      if (!/^[a-f0-9]{16,64}$/i.test(shardId)) {
        return res.status(400).json({ error: "Invalid shardId format." });
      }

      const row = database.memory.getCompiledDatasetShardById(shardId);
      if (!row) {
        return res.status(404).json({ error: "Dataset shard not found." });
      }
      if (row.tenant_scope !== "public" && !canAccessPrivateScope(database, req)) {
        return res.status(404).json({ error: "Dataset shard not found." });
      }

      const absPath = path.resolve(mlStorageDir, row.storage_path);
      if (!absPath.startsWith(path.resolve(mlStorageDir)) || !fs.existsSync(absPath)) {
        return res.status(404).json({ error: "Dataset shard file missing on storage." });
      }

      const stat = fs.statSync(absPath);
      const total = stat.size;
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
      res.setHeader("ETag", `"${shardId}"`);

      const rangeHeader = req.headers.range;
      if (rangeHeader && /^bytes=\d*-\d*$/.test(rangeHeader)) {
        const [startStr, endStr] = rangeHeader.replace("bytes=", "").split("-");
        const start = startStr ? Number(startStr) : 0;
        const end = endStr ? Math.min(total - 1, Number(endStr)) : total - 1;
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
          res.setHeader("Content-Range", `bytes */${total}`);
          return res.status(416).end();
        }
        const chunkLen = end - start + 1;
        res.status(206);
        res.setHeader("Content-Range", `bytes ${start}-${end}/${total}`);
        res.setHeader("Content-Length", String(chunkLen));
        const fd = fs.openSync(absPath, "r");
        try {
          const buf = Buffer.allocUnsafe(chunkLen);
          fs.readSync(fd, buf, 0, chunkLen, start);
          return res.send(buf);
        } finally {
          fs.closeSync(fd);
        }
      }

      res.setHeader("Content-Length", String(total));
      return res.send(fs.readFileSync(absPath));
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to stream dataset shard") });
    }
  });

  return router;
}
