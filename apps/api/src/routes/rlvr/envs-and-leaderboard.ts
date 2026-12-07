// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLVR environments, redacted task exports, certified leaderboard, and benchmark catalog routes.
 */

import express from "express";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import type { RlvrLeaderboardEntry } from "../../services/rlvr-store.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import {
  buildRedactedExportData,
  findEnvByOrgAndName,
  queryBenchmarkCatalog,
  sanitizePublicValue,
  sortLeaderboardEntries,
  type RlvrRouterContext,
} from "./rlvr-verifiers.js";

const RLVR_ENVIRONMENT_CARD_SCHEMA = {
  type: "object",
  properties: {
    envId: { type: "string", required: true },
    org: { type: "string", required: true },
    slug: { type: "string", required: true },
    name: { type: "string", required: true },
    version: { type: "string", required: true },
    description: { type: "string" },
    license: { type: "string" },
    languages: { type: "array", required: true, items: { type: "string" } },
    modality: { type: "string", required: true },
    episodeMode: { type: "string", required: true },
    procedural: { type: "boolean", required: true },
    sealedEval: { type: "boolean", required: true },
    ciBadge: { type: "string", required: true },
    passed: { type: "boolean", required: true },
    p50Ms: { type: "number", required: true },
    p95Ms: { type: "number", required: true },
    manifestSha256: { type: "string", required: true },
    episode: {
      type: "object",
      properties: {
        mode: { type: "string", required: true },
        maxTurns: { type: "number", required: true },
        editablePaths: { type: "array", required: true, items: { type: "string" } },
        allowedTools: { type: "array", required: true, items: { type: "string" } },
      },
    },
    sandbox: {
      type: "object",
      properties: {
        timeoutMs: { type: "number", required: true },
        memoryLimitMiB: { type: "number", required: true },
        fuelBudget: { type: "number", required: true },
        sealedEval: { type: "boolean", required: true },
      },
    },
    publicParams: {
      type: "object",
      properties: {},
      additionalProperties: {
        type: "object",
        properties: {
          dist: { type: "string", required: true },
          min: { type: "number" },
          max: { type: "number" },
          values: { type: "array" },
          unit: { type: "string" },
          visibility: { type: "string" },
        },
      },
    },
    publicFiles: { type: "array", required: true, items: { type: "string" } },
    editableFiles: { type: "array", required: true, items: { type: "string" } },
    redactedManifest: {
      type: "object",
      required: true,
      properties: {
        name: { type: "string", required: true },
        version: { type: "string", required: true },
        description: { type: "string" },
        license: { type: "string" },
        main: { type: "string" },
        languages: { type: "array", items: { type: "string" } },
      },
    },
    spaceId: { type: "string" },
    spaceNamespace: { type: "string" },
    spaceSlug: { type: "string" },
    leaderboardCount: { type: "number", required: true },
  },
} as const;

const RLVR_LEADERBOARD_ENTRY_SCHEMA = {
  type: "object",
  properties: {
    envId: { type: "string", required: true },
    modelId: { type: "string", required: true },
    seed: { type: "number", required: true },
    turns: { type: "number", required: true },
    reward: { type: "number", required: true },
    hardPass: { type: "boolean", required: true },
    certified: { type: "boolean", required: true },
    certificate: {
      type: "object",
      required: true,
      properties: {
        certificateId: { type: "string", required: true },
        verdictSha256: { type: "string", required: true },
        manifestSha256: { type: "string", required: true },
        timestampMs: { type: "number", required: true },
        keyId: { type: "string", required: true },
        algorithm: { type: "string", enum: ["Ed25519"] as const, required: true },
        signatureBase64: { type: "string", required: true },
      },
    },
    timestampMs: { type: "number", required: true },
  },
} as const;

/**
 * Creates the Express sub-router for RLVR environment discovery, leaderboard queries,
 * redacted benchmark exports, and the RLVR benchmark task catalog.
 */
export function createEnvsAndLeaderboardRouter(ctx: RlvrRouterContext): express.Router {
  const router = express.Router();

  // 1. GET /api/v1/rlvr/envs
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/rlvr",
      path: "/envs",
      summary: "List RLVR Hub environments",
      tags: ["rlvr"],
      query: {
        type: "object",
        properties: {
          modality: { type: "string", description: "Filter environments by modality." },
          q: { type: "string", description: "Search filter across environment fields." },
          spaceId: { type: "string", description: "Filter environments by Space ID." },
        },
      } as const,
      responses: {
        200: {
          description: "List of RLVR Hub environments",
          schema: {
            type: "object",
            properties: {
              environments: { type: "array", required: true, items: RLVR_ENVIRONMENT_CARD_SCHEMA },
              total: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    async ({ query, res, send }) => {
      try {
        const envs = await ctx.getEnvironments();
        const modalityFilter = typeof query.modality === "string" ? query.modality.trim().toLowerCase() : "";
        const queryFilter = typeof query.q === "string" ? query.q.trim().toLowerCase() : "";
        const spaceIdFilter = typeof query.spaceId === "string" ? query.spaceId.trim() : "";

        let cards = envs.map(ctx.toPublicCard);

        if (spaceIdFilter) {
          cards = cards.filter((c) => (c as { spaceId?: string }).spaceId === spaceIdFilter);
        }

        if (modalityFilter) {
          cards = cards.filter((c) => c.modality.toLowerCase() === modalityFilter);
        }

        if (queryFilter) {
          cards = cards.filter((c) => {
            const haystack = [
              c.envId,
              c.org,
              c.slug,
              c.name,
              c.description ?? "",
              c.modality,
              c.ciBadge,
              ...c.languages,
            ]
              .join(" ")
              .toLowerCase();
            return haystack.includes(queryFilter);
          });
        }

        send(200, {
          environments: cards,
          total: cards.length,
        });
      } catch (err: unknown) {
        logger.error("[RlvrRouter] Error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to process RLVR request") });
      }
    },
  );

  // 2. GET /api/v1/rlvr/envs/:org/:name
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/rlvr",
      path: "/envs/:org/:name",
      summary: "Get RLVR environment details and certified leaderboard",
      tags: ["rlvr"],
      params: {
        type: "object",
        properties: {
          org: { type: "string", required: true },
          name: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "RLVR environment card and leaderboard",
          schema: {
            type: "object",
            properties: {
              environment: { ...RLVR_ENVIRONMENT_CARD_SCHEMA, required: true },
              leaderboard: { type: "array", required: true, items: RLVR_LEADERBOARD_ENTRY_SCHEMA },
            },
          } as const,
        },
      },
    },
    async ({ params, res, send }) => {
      try {
        const org = String(params.org ?? "").trim();
        const name = String(params.name ?? "").trim();
        const envs = await ctx.getEnvironments();
        const env = findEnvByOrgAndName(envs, org, name);
        if (!env) {
          res.status(404).json({ error: `RLVR environment not found: ${org}/${name}` });
          return;
        }

        send(200, {
          environment: ctx.toPublicCard(env),
          leaderboard: ctx.hubStore.getLeaderboard(env.envId),
        });
      } catch (err: unknown) {
        logger.error("[RlvrRouter] Error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to process RLVR request") });
      }
    },
  );

  // 2a. GET /api/v1/rlvr/leaderboard
  router.get("/leaderboard", (req, res) => {
    try {
      const envIdRaw = typeof req.query["envId"] === "string" ? req.query["envId"].trim() : "";
      const envIdFilter = envIdRaw.replace(/^@/, "");
      const certifiedOnlyRaw =
        typeof req.query["certifiedOnly"] === "string" ? req.query["certifiedOnly"].trim().toLowerCase() : "";
      const certifiedOnly = certifiedOnlyRaw === "true" || certifiedOnlyRaw === "1";
      const limitRaw = typeof req.query["limit"] === "string" ? Number(req.query["limit"]) : undefined;
      const limit =
        limitRaw !== undefined && Number.isFinite(limitRaw) && limitRaw >= 0 ? Math.trunc(limitRaw) : undefined;

      const byKey = new Map<string, RlvrLeaderboardEntry>();
      for (const entry of ctx.hubStore.listAllLeaderboardEntries()) {
        byKey.set(`${entry.envId}:${entry.certificate.certificateId}:${entry.timestampMs}`, entry);
      }
      for (const entry of ctx.globalLeaderboard) {
        byKey.set(`${entry.envId}:${entry.certificate.certificateId}:${entry.timestampMs}`, entry);
      }
      let entries = sortLeaderboardEntries(Array.from(byKey.values()));

      if (envIdFilter) {
        entries = entries.filter((e) => e.envId === envIdFilter || e.envId.endsWith(`/${envIdFilter}`));
      }
      if (certifiedOnly) {
        entries = entries.filter((e) => e.certified === true);
      }
      if (limit !== undefined) {
        entries = entries.slice(0, limit);
      }

      res.json({
        leaderboard: sanitizePublicValue(entries),
        total: entries.length,
      });
    } catch (err: unknown) {
      logger.error("[RlvrRouter] Error", { error: err });
      res.status(500).json({ error: publicErrorMessage(err, "Failed to process RLVR request") });
    }
  });

  // 2b. GET /api/v1/rlvr/envs/:org/:name/export
  router.get("/envs/:org/:name/export", async (req, res) => {
    try {
      const org = String(req.params["org"] ?? "").trim();
      const name = String(req.params["name"] ?? "").trim();
      const formatRaw =
        typeof req.query["format"] === "string" && req.query["format"].trim().length > 0
          ? req.query["format"].trim().toLowerCase()
          : "inspect_ai";

      if (formatRaw !== "inspect_ai" && formatRaw !== "harbor" && formatRaw !== "hf_dataset") {
        res.status(400).json({
          error: `Unsupported export format '${formatRaw}'. Supported formats: inspect_ai, harbor, hf_dataset.`,
        });
        return;
      }

      const envs = await ctx.getEnvironments();
      const env = findEnvByOrgAndName(envs, org, name);
      if (!env) {
        res.status(404).json({ error: `RLVR environment not found: ${org}/${name}` });
        return;
      }

      const exported = buildRedactedExportData(env);

      if (formatRaw === "inspect_ai") {
        res.json(
          sanitizePublicValue({
            format: "inspect_ai",
            schemaVersion: "1.0",
            envId: env.envId,
            name: env.cardBase.name,
            version: env.cardBase.version,
            modality: exported.modality,
            manifestSha256: env.cardBase.manifestSha256,
            prompt: exported.prompt,
            publicFiles: exported.publicFiles,
            editableFiles: exported.editableFiles,
            publicParams: exported.publicParams,
            ...(exported.episode !== undefined ? { episode: exported.episode } : {}),
            ...(exported.sandbox !== undefined ? { sandbox: exported.sandbox } : {}),
            task: {
              name: env.envId,
              dataset: [
                {
                  id: `${env.envId}@${env.cardBase.version}`,
                  input: exported.prompt,
                  files: exported.publicFiles,
                  metadata: {
                    envId: env.envId,
                    modality: exported.modality,
                    editableFiles: exported.editableFiles,
                    publicParams: exported.publicParams,
                    ...(exported.episode !== undefined ? { episode: exported.episode } : {}),
                    ...(exported.sandbox !== undefined ? { sandbox: exported.sandbox } : {}),
                    manifestSha256: env.cardBase.manifestSha256,
                  },
                },
              ],
              solver: ["generate"],
              scorer: {
                type: "modelscript_sealed_eval",
                endpoint: "/api/v1/rlvr/sealed-submit",
                envId: env.envId,
              },
              sandbox: {
                type: "modelscript-wasm",
                ...(exported.sandbox ?? {}),
              },
            },
          }),
        );
        return;
      }

      if (formatRaw === "harbor") {
        res.json(
          sanitizePublicValue({
            format: "harbor",
            schemaVersion: "1.0",
            taskId: env.envId,
            envId: env.envId,
            name: env.cardBase.name,
            version: env.cardBase.version,
            modality: exported.modality,
            manifestSha256: env.cardBase.manifestSha256,
            instruction: exported.prompt,
            prompt: exported.prompt,
            publicFiles: exported.publicFiles,
            editableFiles: exported.editableFiles,
            publicParams: exported.publicParams,
            ...(exported.episode !== undefined ? { episode: exported.episode } : {}),
            ...(exported.sandbox !== undefined ? { sandbox: exported.sandbox } : {}),
            verifier: {
              mode: "sealed_remote",
              endpoint: "/api/v1/rlvr/sealed-submit",
              evalJobsEndpoint: "/api/v1/rlvr/eval-jobs",
              envId: env.envId,
            },
          }),
        );
        return;
      }

      // formatRaw === "hf_dataset"
      res.json(
        sanitizePublicValue({
          format: "hf_dataset",
          schemaVersion: "1.0",
          datasetName: env.envId,
          split: "test",
          envId: env.envId,
          version: env.cardBase.version,
          modality: exported.modality,
          manifestSha256: env.cardBase.manifestSha256,
          prompt: exported.prompt,
          publicFiles: exported.publicFiles,
          editableFiles: exported.editableFiles,
          publicParams: exported.publicParams,
          ...(exported.episode !== undefined ? { episode: exported.episode } : {}),
          ...(exported.sandbox !== undefined ? { sandbox: exported.sandbox } : {}),
          features: [
            "env_id",
            "version",
            "modality",
            "prompt",
            "public_files",
            "editable_files",
            "public_params",
            "episode",
            "sandbox",
            "manifest_sha256",
          ],
          rows: [
            {
              env_id: env.envId,
              version: env.cardBase.version,
              modality: exported.modality,
              prompt: exported.prompt,
              public_files: exported.publicFiles,
              editable_files: exported.editableFiles,
              public_params: exported.publicParams,
              ...(exported.episode !== undefined ? { episode: exported.episode } : {}),
              ...(exported.sandbox !== undefined ? { sandbox: exported.sandbox } : {}),
              manifest_sha256: env.cardBase.manifestSha256,
            },
          ],
        }),
      );
    } catch (err: unknown) {
      logger.error("[RlvrRouter] Error", { error: err });
      res.status(500).json({ error: publicErrorMessage(err, "Failed to process RLVR request") });
    }
  });

  // 10. GET /api/v1/rlvr/benchmarks
  router.get("/benchmarks", (req, res) => {
    try {
      const splitParam = typeof req.query["split"] === "string" ? req.query["split"].trim() : "";
      const difficultyParam = typeof req.query["difficulty"] === "string" ? req.query["difficulty"].trim() : "";
      const dialectParam = typeof req.query["dialect"] === "string" ? req.query["dialect"].trim() : "";
      const familyParam = typeof req.query["family"] === "string" ? req.query["family"].trim() : "";
      const envIdParam =
        typeof req.query["envId"] === "string"
          ? req.query["envId"].trim()
          : typeof req.query["env_id"] === "string"
            ? req.query["env_id"].trim()
            : "";
      const includePolyglotRaw =
        typeof req.query["includePolyglot"] === "string" ? req.query["includePolyglot"].trim().toLowerCase() : "";
      const suiteRaw = typeof req.query["suite"] === "string" ? req.query["suite"].trim().toLowerCase() : "";
      const includeAll = includePolyglotRaw === "true" || includePolyglotRaw === "1" || suiteRaw === "all";

      const offsetRaw = typeof req.query["offset"] === "string" ? Number(req.query["offset"]) : undefined;
      const offset =
        offsetRaw !== undefined && Number.isFinite(offsetRaw) && offsetRaw >= 0 ? Math.trunc(offsetRaw) : 0;

      const limitRaw = typeof req.query["limit"] === "string" ? Number(req.query["limit"]) : undefined;
      const limit =
        limitRaw !== undefined && Number.isFinite(limitRaw) && limitRaw >= 0 ? Math.trunc(limitRaw) : undefined;

      res.json(
        queryBenchmarkCatalog({
          split: splitParam || undefined,
          difficulty: difficultyParam || undefined,
          dialect: dialectParam || undefined,
          family: familyParam || undefined,
          envId: envIdParam || undefined,
          includeAll,
          offset,
          limit,
        }),
      );
    } catch (err: unknown) {
      logger.error("[RlvrRouter] Error", { error: err });
      res.status(500).json({ error: publicErrorMessage(err, "Failed to process RLVR request") });
    }
  });

  return router;
}
