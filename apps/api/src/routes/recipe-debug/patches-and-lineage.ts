// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import path from "node:path";
import type { LibraryDatabase } from "../../database.js";
import type {
  CompiledDatasetShardRow,
  OverlayPatchAction,
  OverlayPatchRow,
} from "../../database/repositories/recipe-debug.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { getOrCreateDiskAnnService } from "../../services/diskann-memory.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { mapPatchRow, parseJsonSafe, resolveCallerOrgId, VALID_PATCH_ACTIONS } from "./recipe-helpers.js";

function mapPatchRowWithSpace(row: OverlayPatchRow) {
  return {
    ...mapPatchRow(row),
    spaceId: row.space_id ?? null,
  };
}

export function patchesAndLineageRouter(database: LibraryDatabase, storageDir?: string): Router {
  const router = createRouter();

  /**
   * GET /api/v1/recipes/patches and GET /api/v1/recipes/overlays
   * Lists immutable overlay patches filtered optionally by `recipeName`, `exampleId`, or `spaceId`.
   */
  router.get(["/patches", "/overlays"], optionalAuth, (req: Request, res: Response) => {
    try {
      const recipeName = typeof req.query["recipeName"] === "string" ? req.query["recipeName"].trim() : "";
      const exampleId = typeof req.query["exampleId"] === "string" ? req.query["exampleId"].trim() : "";
      const spaceId = typeof req.query["spaceId"] === "string" ? req.query["spaceId"].trim() : "";

      const rows = database.recipeDebug.listOverlayPatches({
        recipeName: recipeName || undefined,
        exampleId: exampleId || undefined,
        spaceId: spaceId || undefined,
      });
      const patches = rows.map(mapPatchRowWithSpace);
      return res.json({ patches, total: patches.length });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to list dataset overlay patches") });
    }
  });

  /**
   * POST /api/v1/recipes/patches and POST /api/v1/recipes/overlays
   * Persists a new immutable overlay patch (`quarantine`, `patch_source`, or `hypergraph_override`).
   */
  router.post(["/patches", "/overlays"], requireAuth, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        recipeName?: unknown;
        exampleId?: unknown;
        action?: unknown;
        reason?: unknown;
        patchedSource?: unknown;
        hypergraphOverrides?: unknown;
        overrides?: unknown;
        constraints?: unknown;
        spaceId?: unknown;
      };

      const recipeName = typeof body.recipeName === "string" ? body.recipeName.trim() : "";
      const exampleId = typeof body.exampleId === "string" ? body.exampleId.trim() : "";
      const action = typeof body.action === "string" ? (body.action.trim() as OverlayPatchAction) : null;
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      const spaceId = typeof body.spaceId === "string" && body.spaceId.trim() ? body.spaceId.trim() : null;

      if (!recipeName) {
        return res.status(400).json({ error: "recipeName string is required." });
      }
      if (!exampleId) {
        return res.status(400).json({ error: "exampleId string is required." });
      }
      if (!action || !VALID_PATCH_ACTIONS.has(action)) {
        return res.status(400).json({
          error: "action must be one of 'quarantine', 'patch_source', or 'hypergraph_override'.",
        });
      }

      const patchedSource = typeof body.patchedSource === "string" ? body.patchedSource : null;
      if (action === "patch_source" && patchedSource === null) {
        return res.status(400).json({ error: "patchedSource string is required when action === 'patch_source'." });
      }

      const rawOverrides = body.hypergraphOverrides ?? body.overrides;
      const overridesArr = Array.isArray(rawOverrides) ? rawOverrides : null;
      const constraintsArr = Array.isArray(body.constraints) ? body.constraints : null;
      const hasOverrides = overridesArr !== null && overridesArr.length > 0;
      const hasConstraints = constraintsArr !== null && constraintsArr.length > 0;
      if (action === "hypergraph_override" && !hasOverrides && !hasConstraints) {
        return res.status(400).json({
          error:
            "hypergraphOverrides (or overrides) or constraints non-empty array is required when action === 'hypergraph_override'.",
        });
      }

      const overridesJson = hasConstraints
        ? JSON.stringify({
            ...(hasOverrides ? { overrides: overridesArr } : {}),
            constraints: constraintsArr,
          })
        : overridesArr
          ? JSON.stringify(overridesArr)
          : null;
      const createdBy = req.user?.id ?? null;

      const inserted = database.recipeDebug.createOverlayPatch({
        recipeName,
        exampleId,
        action,
        reason,
        patchedSource,
        overridesJson,
        createdBy,
        spaceId,
      });

      let quarantinedMemoryChunks = 0;
      if (action === "quarantine") {
        try {
          const diskAnnDir = storageDir ? path.join(storageDir, "ml-memory") : undefined;
          quarantinedMemoryChunks = getOrCreateDiskAnnService(database, diskAnnDir).quarantineBySourceUri(
            exampleId,
            true,
          );
        } catch {
          // Non-fatal DiskANN sync
        }
      }

      return res.status(201).json({
        success: true,
        patch: mapPatchRowWithSpace(inserted),
        ...(action === "quarantine" ? { quarantinedMemoryChunks } : {}),
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to create dataset overlay patch") });
    }
  });

  /**
   * GET /api/v1/recipes/lineage/:exampleId
   * Computes Blast Radius for an `exampleId` (or URI substring) across:
   *   1. `dataset_overlay_patches`
   *   2. `compiled_dataset_shards` (matching provenance, uris, exampleIds, recipe_names, or patched recipes)
   *   3. `memory_chunks` (respecting RBAC tenant scope)
   */
  router.get("/lineage/:exampleId", optionalAuth, (req: Request, res: Response) => {
    try {
      const rawParam = String(req.params["exampleId"] ?? "").trim();
      if (!rawParam) {
        return res.status(400).json({ error: "exampleId parameter is required." });
      }

      const needle = rawParam;
      const needleLower = needle.toLowerCase();
      const likePattern = `%${needle}%`;
      const callerOrgId = resolveCallerOrgId(req);

      // 1. Matching overlay patches
      const patchRows = database.recipeDebug.searchOverlayPatchesForLineage(needle, likePattern);

      const overlayPatches = patchRows.map(mapPatchRowWithSpace);
      const patchedRecipeNames = new Set(overlayPatches.map((p) => p.recipeName));

      // 2. Scan compiled_dataset_shards for matching provenance / uris / exampleIds / recipe_names
      const shardRows = database.recipeDebug.listPublicCompiledDatasetShards();

      const compiledShards: {
        shardId: string;
        recipeName: string;
        recipeVersion: string;
        datasetKind: CompiledDatasetShardRow["dataset_kind"];
        dialect: string;
        mMin: number;
        mMax: number;
        exampleCount: number;
        byteSize: number;
        matchReasons: string[];
        provenance: Record<string, unknown>;
        createdAt: string;
      }[] = [];

      for (const row of shardRows) {
        const provenance = parseJsonSafe<Record<string, unknown>>(row.provenance_json, {});
        const matchReasons: string[] = [];

        if (row.shard_id.toLowerCase().includes(needleLower)) {
          matchReasons.push("shard_id");
        }
        if (row.recipe_name.toLowerCase().includes(needleLower)) {
          matchReasons.push("recipe_name");
        }
        if (patchedRecipeNames.has(row.recipe_name)) {
          matchReasons.push("overlay_patch_recipe");
        }
        if (row.provenance_json.toLowerCase().includes(needleLower)) {
          matchReasons.push("provenance");
        }

        if (matchReasons.length > 0) {
          compiledShards.push({
            shardId: row.shard_id,
            recipeName: row.recipe_name,
            recipeVersion: row.recipe_version,
            datasetKind: row.dataset_kind,
            dialect: row.dialect,
            mMin: row.m_min,
            mMax: row.m_max,
            exampleCount: row.example_count,
            byteSize: row.byte_size,
            matchReasons,
            provenance,
            createdAt: row.created_at,
          });
        }
      }

      // 3. Scan DiskANN memory_chunks respecting RBAC tenant scope
      const chunkRows = database.recipeDebug.searchMemoryChunksForLineage(callerOrgId, needle, likePattern);

      const memoryChunks = chunkRows.map((c) => ({
        chunkId: c.chunk_id,
        sourceKind: c.source_kind,
        sourceUri: c.source_uri,
        packageName: c.package_name,
        packageVersion: c.package_version,
        gitSha: c.git_sha,
        dialect: c.dialect,
        tenantScope: c.tenant_scope,
        formalVerified: c.formal_verified === 1,
        symbolTags: parseJsonSafe<string[]>(c.symbol_tags_json, []),
        updatedAt: c.updated_at,
      }));

      const affectedRecipes = Array.from(
        new Set([...overlayPatches.map((p) => p.recipeName), ...compiledShards.map((s) => s.recipeName)]),
      ).sort();

      return res.json({
        exampleId: needle,
        blastRadius: {
          totalImpactedArtifacts: overlayPatches.length + compiledShards.length + memoryChunks.length,
          overlayPatchCount: overlayPatches.length,
          impactedShardCount: compiledShards.length,
          impactedRecipeCount: affectedRecipes.length,
          impactedMemoryChunkCount: memoryChunks.length,
          quarantined: overlayPatches.some((p) => p.action === "quarantine"),
          affectedRecipes,
        },
        overlayPatches,
        compiledShards,
        memoryChunks,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to compute example lineage blast radius") });
    }
  });

  return router;
}
