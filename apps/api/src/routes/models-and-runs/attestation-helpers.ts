// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Ed25519 promotion attestation signing/verification, weight storage directory
 * resolution, and shared serialization/validation helpers for `/api/v1/runs`
 * and `/api/v1/models`.
 */

import type { FormalModelEvalReport } from "@modelscript/runtime";
import crypto from "node:crypto";
import path from "node:path";
import type {
  ModelPromotionStage,
  ModelRegistryKind,
  ModelRegistryRow,
  TrainingRunBackend,
  TrainingRunMetricRow,
  TrainingRunRow,
  TrainingRunStatus,
} from "../../database/repositories/models-and-runs.js";
import { getDefaultDatasetSigningKeyPair, type DatasetManifestProof } from "../../services/federated-diskann.js";
import { decodeMultibase, encodeMultibase } from "../../services/git-sync/base58.js";
import { canonicalizeJson } from "../../services/git-sync/jcs.js";

// ─────────────────────────────────────────────────────────────────────────────
// Types & Constants
// ─────────────────────────────────────────────────────────────────────────────

export type { ModelPromotionStage, ModelRegistryKind, TrainingRunBackend, TrainingRunStatus };

export const VALID_MODEL_KINDS = new Set<ModelRegistryKind>(["model-core", "lora-adapter", "projection-head"]);
export const VALID_PROMOTION_STAGES = new Set<ModelPromotionStage>(["draft", "staging", "production", "deprecated"]);
export const VALID_PROMOTION_TARGETS = new Set<Exclude<ModelPromotionStage, "draft">>([
  "staging",
  "production",
  "deprecated",
]);
export const VALID_BACKENDS = new Set<TrainingRunBackend>(["webgpu", "pytorch", "slurm"]);
export const VALID_RUN_STATUSES = new Set<TrainingRunStatus>([
  "queued",
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
]);
export const VALID_STATUS_TRANSITIONS = new Set<Exclude<TrainingRunStatus, "queued">>([
  "running",
  "paused",
  "completed",
  "failed",
  "cancelled",
]);

const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");
const ED25519_MULTICODEC_PREFIX = Buffer.from([0xed, 0x01]);

export interface StoredPromotionProof {
  attestation: Record<string, unknown>;
  proof: DatasetManifestProof;
}

export interface ModelWeightsStorageDirs {
  resolvedStorageDir: string;
  weightsBaseDir: string;
  weightsTmpDir: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Ed25519 Promotion Attestation Helpers (`eddsa-jcs-2022`)
// ─────────────────────────────────────────────────────────────────────────────

function extractEd25519PublicKeyMultibase(pubKeyObj: crypto.KeyObject): string {
  const spkiDer = pubKeyObj.export({ type: "spki", format: "der" });
  const rawPub32 = spkiDer.subarray(ED25519_SPKI_PREFIX.length);
  return encodeMultibase(Buffer.concat([ED25519_MULTICODEC_PREFIX, rawPub32]));
}

function ed25519PublicKeyFromMultibase(publicKeyMultibase: string): crypto.KeyObject {
  const decoded = decodeMultibase(publicKeyMultibase);
  const rawPub32 = decoded.length === 34 && decoded[0] === 0xed && decoded[1] === 0x01 ? decoded.subarray(2) : decoded;
  if (rawPub32.length !== 32) {
    throw new Error("Invalid Ed25519 multibase public key length.");
  }
  const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(rawPub32)]);
  return crypto.createPublicKey({ key: spkiDer, format: "der", type: "spki" });
}

export function signPromotionAttestationEd25519(
  payload: Record<string, unknown>,
  options?: {
    privateKeyPem?: string | undefined;
    verificationMethod?: string | undefined;
    created?: string | undefined;
  },
): StoredPromotionProof {
  const privKeyObj = options?.privateKeyPem
    ? crypto.createPrivateKey(options.privateKeyPem)
    : crypto.createPrivateKey(getDefaultDatasetSigningKeyPair().privateKeyPem);
  if (privKeyObj.asymmetricKeyType !== "ed25519") {
    throw new Error(`Unsupported signing key type '${String(privKeyObj.asymmetricKeyType)}'; expected 'ed25519'.`);
  }

  const pubKeyObj = crypto.createPublicKey(privKeyObj);
  const publicKeyMultibase = extractEd25519PublicKeyMultibase(pubKeyObj);
  const publicKeyPem = pubKeyObj.export({ type: "spki", format: "pem" }).toString();

  const cleanPayload: Record<string, unknown> = { ...payload };
  delete cleanPayload["proof"];
  const docHash = crypto.createHash("sha256").update(canonicalizeJson(cleanPayload), "utf8").digest();

  const created = options?.created ?? new Date().toISOString();
  const verificationMethod =
    options?.verificationMethod?.trim() || `did:key:${publicKeyMultibase}#${publicKeyMultibase}`;
  const proofConfig = {
    type: "DataIntegrityProof" as const,
    cryptosuite: "eddsa-jcs-2022" as const,
    created,
    verificationMethod,
    proofPurpose: "assertionMethod" as const,
  };
  const configHash = crypto.createHash("sha256").update(canonicalizeJson(proofConfig), "utf8").digest();
  const signingData = Buffer.concat([configHash, docHash]);
  const signatureBytes = crypto.sign(null, signingData, privKeyObj);

  return {
    attestation: cleanPayload,
    proof: {
      ...proofConfig,
      publicKeyMultibase,
      publicKeyPem,
      payloadSha256: docHash.toString("hex"),
      proofValue: encodeMultibase(signatureBytes),
    },
  };
}

export function verifyPromotionAttestationEd25519(stored: Partial<StoredPromotionProof>): {
  valid: boolean;
  error?: string;
  payloadSha256?: string;
  publicKeyMultibase?: string;
} {
  const payload = stored.attestation;
  const proof = stored.proof;
  if (!payload || typeof payload !== "object" || !proof || typeof proof !== "object") {
    return { valid: false, error: "Missing attestation payload or proof." };
  }
  if (proof.type !== "DataIntegrityProof" || proof.cryptosuite !== "eddsa-jcs-2022") {
    return { valid: false, error: "Unsupported proof type or cryptosuite (expected eddsa-jcs-2022)." };
  }
  if (!proof.proofValue || !proof.created || !proof.verificationMethod) {
    return { valid: false, error: "Missing required proof fields." };
  }

  let pubKeyObj: crypto.KeyObject;
  try {
    if (proof.publicKeyMultibase) {
      pubKeyObj = ed25519PublicKeyFromMultibase(proof.publicKeyMultibase);
    } else if (proof.publicKeyPem) {
      pubKeyObj = crypto.createPublicKey(proof.publicKeyPem);
    } else {
      return { valid: false, error: "No public key present in proof." };
    }
  } catch (err) {
    return { valid: false, error: `Invalid public key: ${err instanceof Error ? err.message : String(err)}` };
  }

  const cleanPayload: Record<string, unknown> = { ...payload };
  delete cleanPayload["proof"];
  const docHash = crypto.createHash("sha256").update(canonicalizeJson(cleanPayload), "utf8").digest();
  const payloadSha256 = docHash.toString("hex");
  if (proof.payloadSha256 && proof.payloadSha256 !== payloadSha256) {
    return { valid: false, error: "Payload SHA-256 mismatch." };
  }

  const proofConfig = {
    type: proof.type,
    cryptosuite: proof.cryptosuite,
    created: proof.created,
    verificationMethod: proof.verificationMethod,
    proofPurpose: proof.proofPurpose ?? "assertionMethod",
  };
  const configHash = crypto.createHash("sha256").update(canonicalizeJson(proofConfig), "utf8").digest();
  const signingData = Buffer.concat([configHash, docHash]);

  try {
    const signatureBytes = decodeMultibase(proof.proofValue);
    const verified = crypto.verify(null, signingData, pubKeyObj, signatureBytes);
    if (!verified) {
      return { valid: false, error: "Ed25519 signature verification failed." };
    }
    return {
      valid: true,
      payloadSha256,
      publicKeyMultibase: extractEd25519PublicKeyMultibase(pubKeyObj),
    };
  } catch (err) {
    return { valid: false, error: `Malformed signature: ${err instanceof Error ? err.message : String(err)}` };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Weight Storage Directory Resolution & Serialization Helpers
// ─────────────────────────────────────────────────────────────────────────────

export function resolveModelWeightsStorageDirs(storageDir: string): ModelWeightsStorageDirs {
  const resolvedStorageDir = path.resolve(storageDir);
  const weightsBaseDir = path.resolve(resolvedStorageDir, "model-weights");
  const weightsTmpDir = path.resolve(weightsBaseDir, "tmp");
  return {
    resolvedStorageDir,
    weightsBaseDir,
    weightsTmpDir,
  };
}

export function parseJsonSafe<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function optionalFiniteNumber(val: unknown): number | null {
  if (val === undefined || val === null) return null;
  const n = typeof val === "number" ? val : Number(val);
  return Number.isFinite(n) ? n : null;
}

export function optionalNonNegInt(val: unknown, fallback: number): number {
  if (val === undefined || val === null) return fallback;
  const n = typeof val === "number" ? val : Number(val);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

export function sanitizePathSegment(value: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  return cleaned || "model";
}

export function mapTrainingRunRow(row: TrainingRunRow) {
  return {
    id: row.id,
    runUid: row.run_uid,
    recipeName: row.recipe_name,
    recipeVersion: row.recipe_version,
    modelName: row.model_name,
    backend: row.backend,
    status: row.status,
    hyperparams: parseJsonSafe<Record<string, unknown>>(row.hyperparams_json, {}),
    shardIds: parseJsonSafe<string[]>(row.shard_ids_json, []),
    slurmJobId: row.slurm_job_id,
    latestCheckpointKey: row.latest_checkpoint_key,
    evalReport: parseJsonSafe<FormalModelEvalReport | null>(row.eval_report_json, null),
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function mapTrainingRunMetricRow(row: TrainingRunMetricRow) {
  return {
    id: row.id,
    runId: row.run_id,
    step: row.step,
    epoch: row.epoch,
    centerLoss: row.center_loss,
    worstCaseLoss: row.worst_case_loss,
    mActive: row.m_active,
    maxSpreadDeltaT: row.max_spread_delta_t,
    prunedCount: row.pruned_count,
    mergedCount: row.merged_count,
    expandedCount: row.expanded_count,
    girardCapCount: row.girard_cap_count,
    gate1To4PassRate: row.gate1_to_4_pass_rate,
    ece: row.ece,
    wqRecallAtK: row.wq_recall_at_k,
    extra: parseJsonSafe<Record<string, unknown>>(row.extra_json, {}),
    recordedAt: row.recorded_at,
  };
}

export function mapModelRegistryRow(row: ModelRegistryRow) {
  return {
    id: row.id,
    name: row.name,
    version: row.version,
    kind: row.kind,
    baseModelRef: row.base_model_ref,
    recipeName: row.recipe_name,
    recipeVersion: row.recipe_version,
    promotionStage: row.promotion_stage,
    parameterScale: row.parameter_scale,
    loraRank: row.lora_rank,
    projectionLayerIndex: row.projection_layer_index,
    retrieverEmbeddingDim: row.retriever_embedding_dim,
    memoryContract: parseJsonSafe<Record<string, unknown> | null>(row.memory_contract_json, null),
    evalReport: parseJsonSafe<FormalModelEvalReport | null>(row.eval_report_json, null),
    zonotopeCert: parseJsonSafe<Record<string, unknown> | null>(row.zonotope_cert_json, null),
    ed25519Proof: parseJsonSafe<StoredPromotionProof | null>(row.ed25519_proof_json, null),
    weightSha256: row.weight_sha256,
    weightBytes: row.weight_bytes,
    storageKey: row.storage_key,
    weightsDownloadUrl: row.storage_key
      ? `/api/v1/models/${encodeURIComponent(row.name)}/${encodeURIComponent(row.version)}/weights`
      : null,
    createdBy: row.created_by,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function isFormalEvalReportLike(value: unknown): value is FormalModelEvalReport {
  if (!value || typeof value !== "object") return false;
  const obj = value as Record<string, unknown>;
  return typeof obj["promoted"] === "boolean";
}

export function normalizeEvalReportForDiff(report: FormalModelEvalReport): FormalModelEvalReport {
  return {
    promoted: Boolean(report.promoted),
    totalCases:
      typeof report.totalCases === "number"
        ? report.totalCases
        : Array.isArray(report.perCase)
          ? report.perCase.length
          : 0,
    formalGatePassRate: typeof report.formalGatePassRate === "number" ? report.formalGatePassRate : 0,
    nonTrivialPassRate: typeof report.nonTrivialPassRate === "number" ? report.nonTrivialPassRate : 0,
    rewardHackingRate: typeof report.rewardHackingRate === "number" ? report.rewardHackingRate : 0,
    diskAnnRecallAtK: typeof report.diskAnnRecallAtK === "number" ? report.diskAnnRecallAtK : 0,
    calibration:
      report.calibration && typeof report.calibration === "object"
        ? report.calibration
        : {
            ece: 0,
            meanSpreadOnErrors: 0,
            meanSpreadOnValid: 0,
            separationGap: 0,
            sampleCount: 0,
          },
    failureReasons: Array.isArray(report.failureReasons) ? report.failureReasons : [],
    perCase: Array.isArray(report.perCase) ? report.perCase : [],
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenAPI & Typed Route Schemas
// ─────────────────────────────────────────────────────────────────────────────

export const FORMAL_MODEL_EVAL_REPORT_SCHEMA = {
  type: "object",
  properties: {
    promoted: { type: "boolean", required: true },
    totalCases: { type: "number", required: true },
    formalGatePassRate: { type: "number", required: true },
    nonTrivialPassRate: { type: "number", required: true },
    rewardHackingRate: { type: "number", required: true },
    diskAnnRecallAtK: { type: "number", required: true },
    calibration: {
      type: "object",
      required: true,
      properties: {
        ece: { type: "number", required: true },
        meanSpreadOnErrors: { type: "number", required: true },
        meanSpreadOnValid: { type: "number", required: true },
        separationGap: { type: "number", required: true },
        sampleCount: { type: "number", required: true },
      },
    },
    failureReasons: { type: "array", required: true, items: { type: "string" } },
    perCase: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          caseId: { type: "string", required: true },
          formalPassed: { type: "boolean", required: true },
          behavioralPassed: { type: "boolean", required: true },
          rewardHacking: { type: "boolean", required: true },
          rewardHackingReasons: { type: "array", required: true, items: { type: "string" } },
          outputSpreadDeltaT: { type: "number", required: true },
        },
      },
    },
  },
} as const;

export const DATASET_MANIFEST_PROOF_SCHEMA = {
  type: "object",
  properties: {
    type: { type: "string", enum: ["DataIntegrityProof"] as const, required: true },
    cryptosuite: { type: "string", enum: ["eddsa-jcs-2022"] as const, required: true },
    created: { type: "string", required: true },
    verificationMethod: { type: "string", required: true },
    proofPurpose: { type: "string", enum: ["assertionMethod"] as const, required: true },
    publicKeyMultibase: { type: "string", required: true },
    publicKeyPem: { type: "string", required: true },
    payloadSha256: { type: "string", required: true },
    proofValue: { type: "string", required: true },
  },
} as const;

export const MODEL_REGISTRY_ENTRY_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    name: { type: "string", required: true },
    version: { type: "string", required: true },
    kind: { type: "string", enum: ["model-core", "lora-adapter", "projection-head"] as const, required: true },
    baseModelRef: { type: "string", required: true, nullable: true },
    recipeName: { type: "string", required: true, nullable: true },
    recipeVersion: { type: "string", required: true, nullable: true },
    promotionStage: { type: "string", enum: ["draft", "staging", "production", "deprecated"] as const, required: true },
    parameterScale: { type: "string", required: true, nullable: true },
    loraRank: { type: "number", required: true, nullable: true },
    projectionLayerIndex: { type: "number", required: true, nullable: true },
    retrieverEmbeddingDim: { type: "number", required: true, nullable: true },
    memoryContract: { type: "object", properties: {}, required: true, nullable: true },
    evalReport: { ...FORMAL_MODEL_EVAL_REPORT_SCHEMA, required: true, nullable: true },
    zonotopeCert: { type: "object", properties: {}, required: true, nullable: true },
    ed25519Proof: {
      type: "object",
      required: true,
      nullable: true,
      properties: {
        attestation: { type: "object", properties: {}, required: true },
        proof: { ...DATASET_MANIFEST_PROOF_SCHEMA, required: true },
      },
    },
    weightSha256: { type: "string", required: true, nullable: true },
    weightBytes: { type: "number", required: true, nullable: true },
    storageKey: { type: "string", required: true, nullable: true },
    weightsDownloadUrl: { type: "string", required: true, nullable: true },
    createdBy: { type: "number", required: true, nullable: true },
    createdAt: { type: "string", required: true },
    updatedAt: { type: "string", required: true },
  },
} as const;

export const EVAL_REPORT_REGRESSION_DIFF_SCHEMA = {
  type: "object",
  properties: {
    promotionChange: {
      type: "string",
      enum: ["unchanged-pass", "unchanged-fail", "promoted", "regressed"] as const,
      required: true,
    },
    formalPassRateDelta: { type: "number", required: true },
    nonTrivialPassRateDelta: { type: "number", required: true },
    rewardHackingRateDelta: { type: "number", required: true },
    eceDelta: { type: "number", required: true },
    flippedPassToFail: { type: "array", required: true, items: { type: "string" } },
    flippedFailToPass: { type: "array", required: true, items: { type: "string" } },
  },
} as const;

export const TRAINING_RUN_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    runUid: { type: "string", required: true },
    recipeName: { type: "string", required: true },
    recipeVersion: { type: "string", required: true },
    modelName: { type: "string", required: true, nullable: true },
    backend: { type: "string", enum: ["webgpu", "pytorch", "slurm"] as const, required: true },
    status: {
      type: "string",
      enum: ["queued", "running", "paused", "completed", "failed", "cancelled"] as const,
      required: true,
    },
    hyperparams: { type: "object", properties: {}, required: true },
    shardIds: { type: "array", required: true, items: { type: "string" } },
    slurmJobId: { type: "string", required: true, nullable: true },
    latestCheckpointKey: { type: "string", required: true, nullable: true },
    evalReport: { ...FORMAL_MODEL_EVAL_REPORT_SCHEMA, required: true, nullable: true },
    startedAt: { type: "string", required: true, nullable: true },
    finishedAt: { type: "string", required: true, nullable: true },
    createdBy: { type: "number", required: true, nullable: true },
    createdAt: { type: "string", required: true },
    updatedAt: { type: "string", required: true },
  },
} as const;

export const TRAINING_RUN_METRIC_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    runId: { type: "number", required: true },
    step: { type: "number", required: true },
    epoch: { type: "number", required: true, nullable: true },
    centerLoss: { type: "number", required: true, nullable: true },
    worstCaseLoss: { type: "number", required: true, nullable: true },
    mActive: { type: "number", required: true, nullable: true },
    maxSpreadDeltaT: { type: "number", required: true, nullable: true },
    prunedCount: { type: "number", required: true },
    mergedCount: { type: "number", required: true },
    expandedCount: { type: "number", required: true },
    girardCapCount: { type: "number", required: true },
    gate1To4PassRate: { type: "number", required: true, nullable: true },
    ece: { type: "number", required: true, nullable: true },
    wqRecallAtK: { type: "number", required: true, nullable: true },
    extra: { type: "object", properties: {}, required: true },
    recordedAt: { type: "string", required: true },
  },
} as const;
