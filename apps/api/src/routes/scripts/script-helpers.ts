// SPDX-License-Identifier: AGPL-3.0-or-later

import type express from "express";
import type { LibraryDatabase } from "../../database.js";
import { checkComputeQuota } from "../../services/hpc/quota-guard.js";
import { CURATED_COMPATIBLE_MODELS } from "../../services/studies/study-catalog.js";
import { findCompatibleModels } from "../../services/studies/study-execution-service.js";
import type {
  CompatibleModelItem,
  StudyDefinition,
  StudyDomain,
  StudyExecutionTarget,
  StudyParameterBinding,
  StudyRunRequest,
  StudyStandardFormat,
} from "../../services/studies/study-types.js";
import { checkComputeSandboxing } from "../../util/compute-sandboxing.js";

export const MAX_SSE_SUBSCRIBERS_PER_JOB = 20;

export type ResolvedStudyDefinition = StudyDefinition & { dbId?: number | undefined };

export interface FormattedTemplateItem {
  id: number;
  name: string;
  slug: string;
  description: string;
  category: StudyDefinition["category"];
  icon: string;
  config: string;
  studyDefinition: ResolvedStudyDefinition;
}

/**
 * Sanitizes a filename or identifier for use in a Content-Disposition header.
 */
export function sanitizeDispositionName(value: string): string {
  return String(value || "job").replace(/[^a-zA-Z0-9_.-]/g, "_") || "job";
}

/**
 * Normalizes a human-readable study template name into a URL-safe slug.
 */
export function slugifyStudyName(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9-_]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * Normalizes either an explicit `parameterBindings` array or a `parameterOverrides` map
 * from a study synthesis/execution request payload.
 */
export function parseParameterBindings(
  rawBindings: unknown,
  rawOverrides: unknown,
): StudyParameterBinding[] | undefined {
  if (Array.isArray(rawBindings)) {
    return rawBindings as StudyParameterBinding[];
  }
  if (rawOverrides && typeof rawOverrides === "object") {
    return Object.entries(rawOverrides as Record<string, unknown>).map(([parameterName, nominalValue]) => ({
      parameterName,
      nominalValue: Number(nominalValue),
    }));
  }
  return undefined;
}

/**
 * Returns true if `idOrSlug` is a purely numeric ID that does not exist in the DB.
 * Used to preserve strict 404 semantics for nonexistent numeric template IDs.
 */
export function isMissingNumericTemplateId(db: LibraryDatabase, idOrSlug: string | number): boolean {
  const str = String(idOrSlug);
  const numericId = parseInt(str, 10);
  if (!Number.isNaN(numericId) && String(numericId) === str) {
    const dbRow = db.getScriptTemplate(numericId);
    return !dbRow;
  }
  return false;
}

/**
 * Formats a resolved study definition into the legacy/REST template list item shape.
 */
export function formatTemplateResponseItem(sd: ResolvedStudyDefinition, fallbackId: number): FormattedTemplateItem {
  return {
    id: sd.dbId ?? fallbackId,
    name: sd.name,
    slug: sd.slug,
    description: sd.description,
    category: sd.category,
    icon: sd.icon,
    config: JSON.stringify(sd),
    studyDefinition: sd,
  };
}

/**
 * Resolves the best matching compatible model (or curated fallback) for a study template.
 */
export function resolveCompatibleModelForStudy(
  db: LibraryDatabase,
  studyDef: StudyDefinition,
  preferredModelName?: unknown,
): CompatibleModelItem {
  const compatModels = findCompatibleModels(db, { templateSlug: studyDef.slug, limit: 10 });
  return (
    compatModels.find((m) => m.qualifiedName === preferredModelName || m.name === preferredModelName) ||
    compatModels[0] ||
    CURATED_COMPATIBLE_MODELS[0]!
  );
}

/**
 * Checks compute sandboxing and quota limits for HPC targets.
 * Returns `true` if execution may proceed, or `false` after writing the HTTP error response.
 */
export function enforceHpcAccessAndQuota(
  db: LibraryDatabase,
  res: express.Response,
  userId: number | null | undefined,
  executionTarget: string,
  computeProfile: string,
  detailedQuotaResponse = false,
): boolean {
  if (!userId || (executionTarget !== "hpc-cluster" && executionTarget !== "hpc-slurm")) {
    return true;
  }
  const user = db.getUserById(userId);
  const sandbox = checkComputeSandboxing(user);
  if (sandbox.sandboxed) {
    res.status(403).json({
      error: sandbox.error,
      code: sandbox.code,
      fallbackAvailable: sandbox.fallbackAvailable,
    });
    return false;
  }
  const quota = checkComputeQuota(userId, computeProfile, db, 0.05);
  if (!quota.allowed) {
    if (detailedQuotaResponse) {
      res.status(402).json({
        error: "Payment Required",
        message: quota.reason,
        creditBalance: quota.userBalance,
        required: quota.estimatedCost,
      });
    } else {
      res.status(402).json({ error: quota.reason });
    }
    return false;
  }
  return true;
}

/**
 * Extracts a `StudyRunRequest` from an HTTP request body for synthesis or study execution.
 */
export function buildStudyRequestFromBody(
  templateSlug: string,
  body: Record<string, unknown>,
  options: {
    normalizeSlurmTarget?: boolean;
    includeStandardFormat?: boolean;
    includeStudyInstanceSource?: boolean;
  } = {},
): StudyRunRequest {
  const parameterBindings = parseParameterBindings(body["parameterBindings"], body["parameterOverrides"]);
  const rawTarget = body["executionTarget"] as StudyExecutionTarget | "hpc-slurm" | undefined;
  const executionTarget: StudyExecutionTarget | undefined =
    options.normalizeSlurmTarget && rawTarget === "hpc-slurm"
      ? "hpc-cluster"
      : (rawTarget as StudyExecutionTarget | undefined);

  const req: StudyRunRequest = {
    templateIdOrSlug: templateSlug,
    modelId: body["modelId"] as string | undefined,
    modelName: body["modelName"] as string | undefined,
    modelDomain: (body["modelDomain"] || body["dialect"]) as StudyDomain | undefined,
    modelCode: (body["modelCode"] || body["code"]) as string | undefined,
    packageName: body["packageName"] as string | undefined,
    packageVersion: body["packageVersion"] as string | undefined,
    executionTarget,
    computeProfile: body["computeProfile"] as string | undefined,
    inputs: (body["inputs"] || body["studyInputs"] || body["config"]) as
      Record<string, string | number | boolean> | undefined,
    parameterBindings,
    observables: body["observables"] as string[] | undefined,
    saveInstanceToPackage: (body["saveInstanceToPackage"] ?? body["linkToPackage"]) as string | boolean | undefined,
    linkToPackage: (body["linkToPackage"] ?? body["saveInstanceToPackage"]) as string | boolean | undefined,
    targetArtifact: body["targetArtifact"] as string | undefined,
  };

  if (options.includeStandardFormat) {
    req.standardFormat = body["standardFormat"] as StudyStandardFormat | undefined;
  }
  if (options.includeStudyInstanceSource) {
    req.studyInstanceSource = body["studyInstanceSource"] as string | undefined;
  }

  return req;
}
