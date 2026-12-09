// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Model Registry, Formal-Proof-Gated Promotion, and Chunked Multipart Weight
 * Storage Router (`/api/v1/models`).
 */

import { diffEvalReports, type EvalReportRegressionDiff, type FormalModelEvalReport } from "@modelscript/ml";
import type { Request, RequestHandler, Response, Router } from "express";
import { Router as createRouter } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { LibraryDatabase } from "../../database.js";
import type {
  ModelPromotionStage,
  ModelRegistryKind,
  ModelRegistryRow,
} from "../../database/repositories/models-and-runs.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  DATASET_MANIFEST_PROOF_SCHEMA,
  EVAL_REPORT_REGRESSION_DIFF_SCHEMA,
  isFormalEvalReportLike,
  mapModelRegistryRow,
  MODEL_REGISTRY_ENTRY_SCHEMA,
  normalizeEvalReportForDiff,
  optionalFiniteNumber,
  parseJsonSafe,
  resolveModelWeightsStorageDirs,
  sanitizePathSegment,
  signPromotionAttestationEd25519,
  VALID_MODEL_KINDS,
  VALID_PROMOTION_STAGES,
  VALID_PROMOTION_TARGETS,
} from "./attestation-helpers.js";

function isAdminUser(req: Request): boolean {
  return Boolean(
    req.user && (req.user.role === "admin" || req.user.accountType === "admin" || req.user.account_type === "admin"),
  );
}

const MODEL_REGISTRY_ENTRY_WITH_SPACE_SCHEMA = {
  ...MODEL_REGISTRY_ENTRY_SCHEMA,
  properties: {
    ...MODEL_REGISTRY_ENTRY_SCHEMA.properties,
    spaceId: { type: "string", required: true, nullable: true },
  },
} as const;

function serializeModelRegistryEntry(row: ModelRegistryRow) {
  return {
    ...mapModelRegistryRow(row),
    spaceId: row.space_id ?? null,
  };
}

export function modelsRouter(database: LibraryDatabase, storageDir: string): Router {
  const router = createRouter();
  const { resolvedStorageDir, weightsBaseDir, weightsTmpDir } = resolveModelWeightsStorageDirs(storageDir);

  /**
   * Allow ModelScript Package Registry Streaming Catalog queries (`/api/v1/models?includeSvg=1|domain=...|package=...|subpackage=...|q=...`)
   * to fall through to `registryCatalogRouter`.
   */
  const fallthroughToRegistryCatalog: RequestHandler = (req, _res, next) => {
    if (
      req.query["includeSvg"] !== undefined ||
      req.query["domain"] !== undefined ||
      req.query["subpackage"] !== undefined ||
      req.query["package"] !== undefined ||
      req.query["q"] !== undefined
    ) {
      next("route");
      return;
    }
    next();
  };

  /**
   * GET /api/v1/models
   * Lists registered models filtered by optional `kind`, `promotionStage`, `name`.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/models",
      path: "/",
      summary: "List registered ML models",
      tags: ["models"],
      middleware: [optionalAuth, fallthroughToRegistryCatalog],
      query: {
        type: "object",
        properties: {
          spaceId: { type: "string", description: "Filter by Space ID." },
          space_id: { type: "string", description: "Snake-case alias for spaceId." },
          kind: { type: "string", description: "Filter by model kind (model-core, lora-adapter, projection-head)." },
          promotionStage: {
            type: "string",
            description: "Filter by promotion stage (draft, staging, production, deprecated).",
          },
          promotion_stage: { type: "string", description: "Snake-case alias for promotionStage." },
          name: { type: "string", description: "Filter by model name." },
          limit: { type: "number", description: "Maximum number of models to return (1-500)." },
          offset: { type: "number", description: "Pagination offset." },
        },
      } as const,
      responses: {
        200: {
          description: "List of registered models",
          schema: {
            type: "object",
            properties: {
              models: { type: "array", required: true, items: MODEL_REGISTRY_ENTRY_WITH_SPACE_SCHEMA },
              total: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const spaceId =
          typeof query.spaceId === "string"
            ? query.spaceId.trim()
            : typeof query.space_id === "string"
              ? query.space_id.trim()
              : undefined;
        const kind = typeof query.kind === "string" ? query.kind.trim().toLowerCase() : undefined;
        const promotionStage =
          typeof query.promotionStage === "string"
            ? query.promotionStage.trim().toLowerCase()
            : typeof query.promotion_stage === "string"
              ? query.promotion_stage.trim().toLowerCase()
              : undefined;
        const name = typeof query.name === "string" ? query.name.trim() : undefined;

        const limitRaw = query.limit ?? 100;
        const offsetRaw = query.offset ?? 0;
        const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 100;
        const offset = Number.isFinite(offsetRaw) ? Math.max(0, Math.floor(offsetRaw)) : 0;

        if (kind && !VALID_MODEL_KINDS.has(kind as ModelRegistryKind)) {
          res.status(400).json({ error: `Invalid kind filter '${kind}'.` });
          return;
        }
        if (promotionStage && !VALID_PROMOTION_STAGES.has(promotionStage as ModelPromotionStage)) {
          res.status(400).json({ error: `Invalid promotionStage filter '${promotionStage}'.` });
          return;
        }

        const { rows, total } = database.modelsAndRuns.listModels({
          spaceId: spaceId || undefined,
          kind: kind ? (kind as ModelRegistryKind) : undefined,
          promotionStage: promotionStage ? (promotionStage as ModelPromotionStage) : undefined,
          name: name || undefined,
          limit,
          offset,
        });

        send(200, {
          models: rows.map(serializeModelRegistryEntry),
          total,
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list models") });
      }
    },
  );

  /**
   * POST /api/v1/models
   * Registers a `model-core`, `lora-adapter`, or `projection-head` entry with compatibility validation.
   */
  router.post("/", requireAuth, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const name = typeof body["name"] === "string" ? body["name"].trim() : "";
      const version = typeof body["version"] === "string" ? body["version"].trim() : "";
      const kindRaw = typeof body["kind"] === "string" ? body["kind"].trim().toLowerCase() : "";

      if (!name) {
        return res.status(400).json({ error: "name is required." });
      }
      if (!version) {
        return res.status(400).json({ error: "version is required." });
      }
      if (!VALID_MODEL_KINDS.has(kindRaw as ModelRegistryKind)) {
        return res.status(400).json({
          error: "kind must be one of: model-core, lora-adapter, projection-head.",
        });
      }
      const kind = kindRaw as ModelRegistryKind;

      const spaceIdRaw = body["spaceId"] ?? body["space_id"];
      const spaceId = typeof spaceIdRaw === "string" && spaceIdRaw.trim() ? spaceIdRaw.trim() : null;

      const baseModelRefRaw = body["baseModelRef"] ?? body["base_model_ref"];
      const baseModelRef =
        typeof baseModelRefRaw === "string" && baseModelRefRaw.trim() ? baseModelRefRaw.trim() : null;

      const recipeNameRaw = body["recipeName"] ?? body["recipe_name"];
      const recipeName = typeof recipeNameRaw === "string" && recipeNameRaw.trim() ? recipeNameRaw.trim() : null;

      const recipeVersionRaw = body["recipeVersion"] ?? body["recipe_version"];
      const recipeVersion =
        typeof recipeVersionRaw === "string" && recipeVersionRaw.trim() ? recipeVersionRaw.trim() : null;

      const parameterScaleRaw = body["parameterScale"] ?? body["parameter_scale"];
      const parameterScale =
        typeof parameterScaleRaw === "string" && parameterScaleRaw.trim() ? parameterScaleRaw.trim() : null;

      const loraRankRaw = body["loraRank"] ?? body["lora_rank"];
      const loraRank = optionalFiniteNumber(loraRankRaw);
      if (
        loraRankRaw !== undefined &&
        loraRankRaw !== null &&
        (loraRank === null || !Number.isInteger(loraRank) || loraRank <= 0)
      ) {
        return res.status(400).json({ error: "loraRank must be a positive integer." });
      }

      const projLayerRaw = body["projectionLayerIndex"] ?? body["projection_layer_index"];
      const projectionLayerIndex = optionalFiniteNumber(projLayerRaw);
      if (
        projLayerRaw !== undefined &&
        projLayerRaw !== null &&
        (projectionLayerIndex === null || !Number.isInteger(projectionLayerIndex) || projectionLayerIndex < 0)
      ) {
        return res.status(400).json({ error: "projectionLayerIndex must be a non-negative integer." });
      }

      const retrieverDimRaw = body["retrieverEmbeddingDim"] ?? body["retriever_embedding_dim"];
      const retrieverEmbeddingDim = optionalFiniteNumber(retrieverDimRaw);
      if (
        retrieverDimRaw !== undefined &&
        retrieverDimRaw !== null &&
        (retrieverEmbeddingDim === null || !Number.isInteger(retrieverEmbeddingDim) || retrieverEmbeddingDim <= 0)
      ) {
        return res.status(400).json({ error: "retrieverEmbeddingDim must be a positive integer (> 0)." });
      }

      const memoryContractRaw = body["memoryContract"] ?? body["memory_contract"];
      const memoryContract =
        memoryContractRaw && typeof memoryContractRaw === "object" && !Array.isArray(memoryContractRaw)
          ? (memoryContractRaw as Record<string, unknown>)
          : null;

      const evalReportRaw = body["evalReport"] ?? body["eval_report"];
      const evalReport =
        evalReportRaw && typeof evalReportRaw === "object" && !Array.isArray(evalReportRaw)
          ? (evalReportRaw as Record<string, unknown>)
          : null;

      const zonotopeCertRaw = body["zonotopeCert"] ?? body["zonotope_cert"];
      const zonotopeCert =
        zonotopeCertRaw && typeof zonotopeCertRaw === "object" && !Array.isArray(zonotopeCertRaw)
          ? (zonotopeCertRaw as Record<string, unknown>)
          : null;

      // Compatibility checks
      const compatibilityCheck: {
        compatible: boolean;
        checkedBaseModelRef: string | null;
        resolvedBaseModel?: { name: string; version: string; kind: ModelRegistryKind } | undefined;
        notes: string[];
      } = {
        compatible: true,
        checkedBaseModelRef: baseModelRef,
        notes: [],
      };

      if (kind === "lora-adapter" && baseModelRef) {
        const baseRow = database.modelsAndRuns.lookupBaseModelRef(baseModelRef);
        if (baseRow) {
          compatibilityCheck.resolvedBaseModel = {
            name: baseRow.name,
            version: baseRow.version,
            kind: baseRow.kind,
          };
          if (baseRow.kind !== "model-core") {
            return res.status(400).json({
              error: `LoRA adapter baseModelRef '${baseModelRef}' resolved to kind '${baseRow.kind}', expected 'model-core'.`,
            });
          }
          if (
            parameterScale &&
            baseRow.parameter_scale &&
            parameterScale.toLowerCase() !== baseRow.parameter_scale.toLowerCase()
          ) {
            return res.status(400).json({
              error: `LoRA adapter parameterScale '${parameterScale}' is incompatible with base model-core '${baseRow.name}@${baseRow.version}' parameterScale '${baseRow.parameter_scale}'.`,
            });
          }
          if (
            retrieverEmbeddingDim !== null &&
            baseRow.retriever_embedding_dim !== null &&
            retrieverEmbeddingDim !== baseRow.retriever_embedding_dim
          ) {
            return res.status(400).json({
              error: `LoRA adapter retrieverEmbeddingDim (${retrieverEmbeddingDim}) does not match base model-core retrieverEmbeddingDim (${baseRow.retriever_embedding_dim}).`,
            });
          }
          compatibilityCheck.notes.push(
            `Validated compatibility against registered model-core '${baseRow.name}@${baseRow.version}'.`,
          );
        } else {
          compatibilityCheck.notes.push(
            `Base model ref '${baseModelRef}' is not registered locally; skipped registry cross-check.`,
          );
        }
      }

      if (kind === "projection-head") {
        if (retrieverEmbeddingDim !== null && retrieverEmbeddingDim <= 0) {
          return res.status(400).json({
            error: "Projection head retrieverEmbeddingDim must be greater than 0.",
          });
        }
        if (baseModelRef) {
          const baseRow = database.modelsAndRuns.lookupBaseModelRef(baseModelRef);
          if (baseRow) {
            compatibilityCheck.resolvedBaseModel = {
              name: baseRow.name,
              version: baseRow.version,
              kind: baseRow.kind,
            };
            if (baseRow.kind !== "model-core") {
              return res.status(400).json({
                error: `Projection head baseModelRef '${baseModelRef}' resolved to kind '${baseRow.kind}', expected 'model-core'.`,
              });
            }
            if (
              retrieverEmbeddingDim !== null &&
              baseRow.retriever_embedding_dim !== null &&
              retrieverEmbeddingDim !== baseRow.retriever_embedding_dim
            ) {
              return res.status(400).json({
                error: `Projection head retrieverEmbeddingDim (${retrieverEmbeddingDim}) does not match base model-core retrieverEmbeddingDim (${baseRow.retriever_embedding_dim}).`,
              });
            }
          }
        }
      }

      const existing = database.modelsAndRuns.getModelByNameAndVersion(name, version);
      if (existing) {
        return res.status(409).json({ error: `Model '${name}@${version}' already exists.` });
      }

      const inserted = database.modelsAndRuns.createModelEntry({
        name,
        version,
        kind,
        spaceId,
        baseModelRef,
        recipeName,
        recipeVersion,
        parameterScale,
        loraRank,
        projectionLayerIndex,
        retrieverEmbeddingDim,
        memoryContractJson: memoryContract ? JSON.stringify(memoryContract) : null,
        evalReportJson: evalReport ? JSON.stringify(evalReport) : null,
        zonotopeCertJson: zonotopeCert ? JSON.stringify(zonotopeCert) : null,
        createdBy: req.user?.id ?? null,
      });

      return res.status(201).json({
        model: serializeModelRegistryEntry(inserted),
        compatibilityCheck,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to register model") });
    }
  });

  /**
   * GET /api/v1/models/:name/:version
   * Returns full certified model card metadata.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/models",
      path: "/:name/:version",
      summary: "Get certified model card metadata",
      tags: ["models"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Certified model card metadata",
          schema: {
            type: "object",
            properties: {
              model: { ...MODEL_REGISTRY_ENTRY_WITH_SPACE_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ params, res, send }) => {
      try {
        const name = String(params.name ?? "").trim();
        const version = String(params.version ?? "").trim();
        if (!name || !version) {
          res.status(400).json({ error: "name and version are required." });
          return;
        }

        const row = database.modelsAndRuns.getModelByNameAndVersion(name, version);
        if (!row) {
          res.status(404).json({ error: `Model '${name}@${version}' not found.` });
          return;
        }

        send(200, { model: serializeModelRegistryEntry(row) });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch model metadata") });
      }
    },
  );

  /**
   * POST /api/v1/models/:name/:version/promote
   * Formal-Proof-Gated Promotion (`draft -> staging -> production` or `deprecated`).
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/models",
      path: "/:name/:version/promote",
      summary: "Promote a model version through formal-proof gates",
      tags: ["models"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          targetStage: {
            type: "string",
            enum: ["staging", "production", "deprecated"] as const,
            description: "Target promotion stage.",
          },
          stage: {
            type: "string",
            enum: ["staging", "production", "deprecated"] as const,
            description: "Alias for targetStage.",
          },
          evalReport: { type: "object", properties: {}, description: "Formal evaluation report JSON." },
          eval_report: { type: "object", properties: {}, description: "Snake-case alias for evalReport." },
          zonotopeCert: { type: "object", properties: {}, description: "Optional zonotope certificate JSON." },
          zonotope_cert: { type: "object", properties: {}, description: "Snake-case alias for zonotopeCert." },
          privateKeyPem: { type: "string", description: "Optional Ed25519 private key PEM for signing attestation." },
          verificationMethod: { type: "string", description: "Optional DID verificationMethod URI." },
        },
      } as const,
      responses: {
        200: {
          description: "Model promoted with signed Ed25519 attestation",
          schema: {
            type: "object",
            properties: {
              model: { ...MODEL_REGISTRY_ENTRY_WITH_SPACE_SCHEMA, required: true },
              attestation: { type: "object", properties: {}, required: true },
              proof: { ...DATASET_MANIFEST_PROOF_SCHEMA, required: true },
              regressionDiff: EVAL_REPORT_REGRESSION_DIFF_SCHEMA,
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      try {
        const name = String(params.name ?? "").trim();
        const version = String(params.version ?? "").trim();
        if (!name || !version) {
          res.status(400).json({ error: "name and version are required." });
          return;
        }

        const row = database.modelsAndRuns.getModelByNameAndVersion(name, version);
        if (!row) {
          res.status(404).json({ error: `Model '${name}@${version}' not found.` });
          return;
        }
        if (row.created_by !== req.user!.id && !isAdminUser(req)) {
          res.status(403).json({
            error: "Forbidden: only the model owner or an administrator can promote this model.",
          });
          return;
        }

        const safeBody = (body ?? {}) as Record<string, unknown>;
        const targetStageRaw =
          typeof safeBody["targetStage"] === "string"
            ? safeBody["targetStage"].trim().toLowerCase()
            : typeof safeBody["stage"] === "string"
              ? safeBody["stage"].trim().toLowerCase()
              : "";

        if (!VALID_PROMOTION_TARGETS.has(targetStageRaw as Exclude<ModelPromotionStage, "draft">)) {
          res.status(400).json({
            error: "targetStage must be one of: staging, production, deprecated.",
          });
          return;
        }
        const targetStage = targetStageRaw as Exclude<ModelPromotionStage, "draft">;

        const storedEvalReport = parseJsonSafe<FormalModelEvalReport | null>(row.eval_report_json, null);
        const bodyEvalReportRaw = safeBody["evalReport"] ?? safeBody["eval_report"];
        const effectiveEvalReport = isFormalEvalReportLike(bodyEvalReportRaw) ? bodyEvalReportRaw : storedEvalReport;

        let regressionDiff: EvalReportRegressionDiff | undefined;

        if (targetStage === "staging" || targetStage === "production") {
          if (!effectiveEvalReport || !isFormalEvalReportLike(effectiveEvalReport)) {
            res.status(422).json({
              error: `Formal evaluation report is required to promote '${name}@${version}' to '${targetStage}'.`,
              promoted: false,
              failureReasons: ["Missing formal evaluation report (evalReport)."],
            });
            return;
          }

          if (effectiveEvalReport.promoted !== true) {
            const failureReasons =
              Array.isArray(effectiveEvalReport.failureReasons) && effectiveEvalReport.failureReasons.length > 0
                ? effectiveEvalReport.failureReasons
                : ["Formal evaluation report did not pass promotion gate (promoted !== true)."];
            res.status(422).json({
              error: `Formal evaluation gate rejected promotion of '${name}@${version}' to '${targetStage}'.`,
              promoted: false,
              failureReasons,
            });
            return;
          }
        }

        if (targetStage === "production" && effectiveEvalReport) {
          const existingProd = database.modelsAndRuns.getLatestProductionModelOtherThanVersion(name, version);

          if (existingProd && existingProd.eval_report_json) {
            const prevReport = parseJsonSafe<FormalModelEvalReport | null>(existingProd.eval_report_json, null);
            if (prevReport && isFormalEvalReportLike(prevReport)) {
              regressionDiff = diffEvalReports(
                normalizeEvalReportForDiff(prevReport),
                normalizeEvalReportForDiff(effectiveEvalReport),
              );
              if (regressionDiff.flippedPassToFail.length > 0) {
                res.status(422).json({
                  error: `Production promotion blocked: '${name}@${version}' regressed relative to production version '${existingProd.version}'.`,
                  promoted: false,
                  previousProductionVersion: existingProd.version,
                  regressionDiff,
                  failureReasons: [
                    `Regressed ${regressionDiff.flippedPassToFail.length} benchmark case(s) from pass to fail: ${regressionDiff.flippedPassToFail.join(", ")}`,
                  ],
                });
                return;
              }
            }
          }
        }

        const zonotopeCertRaw = safeBody["zonotopeCert"] ?? safeBody["zonotope_cert"];
        const nextZonotopeCertJson =
          zonotopeCertRaw && typeof zonotopeCertRaw === "object"
            ? JSON.stringify(zonotopeCertRaw)
            : row.zonotope_cert_json;

        const nextEvalReportJson =
          bodyEvalReportRaw && typeof bodyEvalReportRaw === "object"
            ? JSON.stringify(bodyEvalReportRaw)
            : row.eval_report_json;

        const nowIso = new Date().toISOString();
        const attestationPayload: Record<string, unknown> = {
          attestationType: "ModelPromotionAttestation",
          modelName: row.name,
          modelVersion: row.version,
          kind: row.kind,
          fromStage: row.promotion_stage,
          toStage: targetStage,
          weightSha256: row.weight_sha256,
          evalSummary: effectiveEvalReport
            ? {
                promoted: effectiveEvalReport.promoted,
                totalCases: effectiveEvalReport.totalCases,
                formalGatePassRate: effectiveEvalReport.formalGatePassRate,
                nonTrivialPassRate: effectiveEvalReport.nonTrivialPassRate,
                rewardHackingRate: effectiveEvalReport.rewardHackingRate,
                diskAnnRecallAtK: effectiveEvalReport.diskAnnRecallAtK,
                ece: effectiveEvalReport.calibration?.ece ?? null,
              }
            : null,
          promotedBy: req.user?.username ?? String(req.user?.id ?? "system"),
          promotedAt: nowIso,
        };

        const privateKeyPem = typeof safeBody["privateKeyPem"] === "string" ? safeBody["privateKeyPem"] : undefined;
        const verificationMethod =
          typeof safeBody["verificationMethod"] === "string" ? safeBody["verificationMethod"] : undefined;

        const signed = signPromotionAttestationEd25519(attestationPayload, {
          privateKeyPem,
          verificationMethod,
          created: nowIso,
        });

        const updated = database.modelsAndRuns.promoteModelEntry({
          modelId: row.id,
          targetStage,
          evalReportJson: nextEvalReportJson,
          zonotopeCertJson: nextZonotopeCertJson,
          ed25519ProofJson: JSON.stringify(signed),
        });

        send(200, {
          model: serializeModelRegistryEntry(updated),
          attestation: signed.attestation,
          proof: signed.proof,
          ...(regressionDiff ? { regressionDiff } : {}),
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to promote model") });
      }
    },
  );

  /**
   * POST /api/v1/models/:name/:version/weights/upload-chunk
   * Stores an individual base64-encoded weight chunk under
   * `<storageDir>/model-weights/tmp/<uploadId>/<chunkIndex>`.
   */
  router.post("/:name/:version/weights/upload-chunk", requireAuth, (req: Request, res: Response) => {
    try {
      const name = String(req.params["name"] ?? "").trim();
      const version = String(req.params["version"] ?? "").trim();
      const row = database.modelsAndRuns.getModelByNameAndVersion(name, version);
      if (!row) {
        return res.status(404).json({ error: `Model '${name}@${version}' not found.` });
      }
      if (row.created_by !== req.user!.id && !isAdminUser(req)) {
        return res.status(403).json({
          error: "Forbidden: only the model owner or an administrator can upload model weights.",
        });
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const uploadId = typeof body["uploadId"] === "string" ? body["uploadId"].trim() : "";
      if (!/^[a-zA-Z0-9._-]{1,128}$/.test(uploadId)) {
        return res.status(400).json({
          error: "uploadId must be 1–128 alphanumeric, '.', '_', or '-' characters.",
        });
      }

      const chunkIndex = optionalFiniteNumber(body["chunkIndex"]);
      if (chunkIndex === null || !Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex > 100_000) {
        return res.status(400).json({ error: "chunkIndex must be a non-negative integer." });
      }

      const dataBase64 = body["dataBase64"];
      if (typeof dataBase64 !== "string") {
        return res.status(400).json({ error: "dataBase64 string is required." });
      }

      const buf = Buffer.from(dataBase64, "base64");
      const userWeightsTmpDir = path.resolve(weightsTmpDir, String(req.user!.id));
      const uploadDir = path.resolve(userWeightsTmpDir, uploadId);
      if (!uploadDir.startsWith(userWeightsTmpDir + path.sep)) {
        return res.status(400).json({ error: "Invalid uploadId path." });
      }

      fs.mkdirSync(uploadDir, { recursive: true });
      const chunkPath = path.join(uploadDir, String(chunkIndex));
      fs.writeFileSync(chunkPath, buf);

      const chunkSha256 = crypto.createHash("sha256").update(buf).digest("hex");
      return res.status(200).json({
        uploadId,
        chunkIndex,
        chunkBytes: buf.length,
        chunkSha256,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to upload weight chunk") });
    }
  });

  /**
   * POST /api/v1/models/:name/:version/weights/complete
   * Re-assembles chunks in numeric index order into `<storageDir>/model-weights/<safeName>-<version>.bin`,
   * verifies optional `expectedSha256`, and updates `weight_sha256`, `weight_bytes`, `storage_key`.
   */
  router.post("/:name/:version/weights/complete", requireAuth, (req: Request, res: Response) => {
    try {
      const name = String(req.params["name"] ?? "").trim();
      const version = String(req.params["version"] ?? "").trim();
      const row = database.modelsAndRuns.getModelByNameAndVersion(name, version);
      if (!row) {
        return res.status(404).json({ error: `Model '${name}@${version}' not found.` });
      }
      if (row.created_by !== req.user!.id && !isAdminUser(req)) {
        return res.status(403).json({
          error: "Forbidden: only the model owner or an administrator can complete weight upload.",
        });
      }

      const body = (req.body ?? {}) as Record<string, unknown>;
      const uploadId = typeof body["uploadId"] === "string" ? body["uploadId"].trim() : "";
      if (!/^[a-zA-Z0-9._-]{1,128}$/.test(uploadId)) {
        return res.status(400).json({
          error: "uploadId must be 1–128 alphanumeric, '.', '_', or '-' characters.",
        });
      }

      const expectedSha256Raw = body["expectedSha256"] ?? body["expected_sha256"];
      const expectedSha256 =
        typeof expectedSha256Raw === "string" && expectedSha256Raw.trim()
          ? expectedSha256Raw.trim().toLowerCase()
          : undefined;

      const totalChunksRaw = body["totalChunks"] ?? body["total_chunks"];
      const totalChunks = optionalFiniteNumber(totalChunksRaw);

      const userWeightsTmpDir = path.resolve(weightsTmpDir, String(req.user!.id));
      const uploadDir = path.resolve(userWeightsTmpDir, uploadId);
      if (!uploadDir.startsWith(userWeightsTmpDir + path.sep) || !fs.existsSync(uploadDir)) {
        return res.status(400).json({ error: `No uploaded chunks found for uploadId '${uploadId}'.` });
      }

      const entries = fs.readdirSync(uploadDir).filter((f) => /^\d+$/.test(f));
      if (entries.length === 0) {
        return res.status(400).json({ error: `Upload '${uploadId}' contains zero chunks.` });
      }

      const chunkIndices = entries.map((f) => Number(f)).sort((a, b) => a - b);
      if (totalChunks !== null) {
        if (!Number.isInteger(totalChunks) || totalChunks <= 0 || chunkIndices.length !== totalChunks) {
          return res.status(400).json({
            error: `Expected ${totalChunks} chunks, found ${chunkIndices.length}.`,
          });
        }
        for (let i = 0; i < totalChunks; i++) {
          if (chunkIndices[i] !== i) {
            return res.status(400).json({ error: `Missing chunkIndex ${i} in upload '${uploadId}'.` });
          }
        }
      }

      fs.mkdirSync(weightsBaseDir, { recursive: true });
      const safeName = sanitizePathSegment(name);
      const safeVersion = sanitizePathSegment(version);
      const finalFileName = `${safeName}-${safeVersion}.bin`;
      const finalPath = path.resolve(weightsBaseDir, finalFileName);
      if (!finalPath.startsWith(weightsBaseDir + path.sep)) {
        return res.status(400).json({ error: "Invalid model weight path." });
      }

      const safeUploadId = sanitizePathSegment(uploadId);
      const stagingPath = path.resolve(weightsBaseDir, `${finalFileName}.assembling-${safeUploadId}-${Date.now()}`);
      if (!stagingPath.startsWith(weightsBaseDir + path.sep)) {
        return res.status(400).json({ error: "Invalid model weight staging path." });
      }
      const hasher = crypto.createHash("sha256");
      let totalBytes = 0;

      const outFd = fs.openSync(stagingPath, "w");
      try {
        for (const idx of chunkIndices) {
          const chunkPath = path.join(uploadDir, String(idx));
          const chunkBuf = fs.readFileSync(chunkPath);
          fs.writeSync(outFd, chunkBuf);
          hasher.update(chunkBuf);
          totalBytes += chunkBuf.length;
        }
      } catch (err) {
        fs.closeSync(outFd);
        fs.rmSync(stagingPath, { force: true });
        throw err;
      }
      fs.closeSync(outFd);

      const actualSha256 = hasher.digest("hex");
      if (expectedSha256 && actualSha256 !== expectedSha256) {
        fs.rmSync(stagingPath, { force: true });
        return res.status(400).json({
          error: "Weight SHA-256 checksum mismatch.",
          expectedSha256,
          actualSha256,
        });
      }

      fs.renameSync(stagingPath, finalPath);
      fs.rmSync(uploadDir, { recursive: true, force: true });

      const storageKey = path.posix.join("model-weights", finalFileName);
      const updated = database.modelsAndRuns.updateModelWeights({
        modelId: row.id,
        weightSha256: actualSha256,
        weightBytes: totalBytes,
        storageKey,
      });

      return res.json({
        model: serializeModelRegistryEntry(updated),
        weightSha256: actualSha256,
        weightBytes: totalBytes,
        storageKey,
        chunksAssembled: chunkIndices.length,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to complete weight upload") });
    }
  });

  /**
   * GET /api/v1/models/:name/:version/weights
   * Streams model weights with HTTP `Range` (206 Partial Content) support and `ETag` (`weight_sha256`).
   */
  router.get("/:name/:version/weights", optionalAuth, (req: Request, res: Response) => {
    try {
      const name = String(req.params["name"] ?? "").trim();
      const version = String(req.params["version"] ?? "").trim();
      const row = database.modelsAndRuns.getModelByNameAndVersion(name, version);
      if (!row) {
        return res.status(404).json({ error: `Model '${name}@${version}' not found.` });
      }
      if (!row.storage_key) {
        return res.status(404).json({ error: `Model '${name}@${version}' has no uploaded weights.` });
      }

      const absPath = path.resolve(resolvedStorageDir, row.storage_key);
      if (!absPath.startsWith(resolvedStorageDir + path.sep) || !fs.existsSync(absPath)) {
        return res.status(404).json({ error: "Model weight file missing on storage." });
      }

      const stat = fs.statSync(absPath);
      const total = stat.size;
      const etag = row.weight_sha256 ? `"${row.weight_sha256}"` : undefined;

      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Type", "application/octet-stream");
      if (etag) {
        res.setHeader("ETag", etag);
        res.setHeader("X-Model-Weight-Sha256", row.weight_sha256!);
      }

      const rangeHeader = req.headers.range;
      if (!rangeHeader && etag && req.headers["if-none-match"] === etag) {
        return res.status(304).end();
      }

      if (rangeHeader) {
        const match = rangeHeader.trim().match(/^bytes=(\d*)-(\d*)$/);
        if (!match) {
          res.setHeader("Content-Range", `bytes */${total}`);
          return res.status(416).end();
        }
        const startStr = match[1] ?? "";
        const endStr = match[2] ?? "";
        let start: number;
        let end: number;

        if (startStr === "" && endStr !== "") {
          const suffixLen = Number(endStr);
          if (!Number.isFinite(suffixLen) || suffixLen <= 0 || total === 0) {
            res.setHeader("Content-Range", `bytes */${total}`);
            return res.status(416).end();
          }
          start = Math.max(0, total - suffixLen);
          end = total - 1;
        } else {
          start = startStr ? Number(startStr) : 0;
          end = endStr ? Math.min(total - 1, Number(endStr)) : total - 1;
        }

        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || start > end || start >= total) {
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
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to stream model weights") });
    }
  });

  return router;
}
