// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Pluggable training-run orchestrator service (`WebhookTrainingOrchestrator`,
 * `DryRunTrainingOrchestrator`) and HMAC-SHA256 webhook/callback signing helpers.
 */

import crypto from "node:crypto";

export interface TrainingRunRecordLike {
  id?: number;
  run_uid?: string;
  runUid?: string;
  model_name?: string | null;
  modelName?: string | null;
  recipe_name?: string;
  recipeName?: string;
  recipe_version?: string;
  recipeVersion?: string;
  backend: string;
  space_id?: string | null;
  spaceId?: string | null;
  hyperparams_json?: string;
  hyperparams?: Record<string, unknown>;
}

export interface TrainingOrchestrationSubmitResult {
  externalJobId: string;
  status: "running" | "queued";
  dryRun: boolean;
  dispatched: boolean;
  orchestratorName: string;
  detail?: Record<string, unknown>;
}

export interface TrainingRunOrchestrator {
  readonly name: string;
  submit(run: TrainingRunRecordLike, plan: Record<string, unknown>): Promise<TrainingOrchestrationSubmitResult>;
}

export interface WebhookTrainingOrchestratorOptions {
  webhookUrl: string;
  secret?: string | undefined;
  fetchFn?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
}

/**
 * Signs a raw JSON payload with HMAC-SHA256 in GitHub/ModelScript `sha256=<hex>` format.
 */
export function signTrainingCallbackPayload(rawBody: string, secret: string): string {
  const digest = crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  return `sha256=${digest}`;
}

/**
 * Verifies an `X-Training-Signature` header against a raw payload using UTF-8 byte-length
 * validation and constant-time comparison (`crypto.timingSafeEqual`).
 */
export function verifyTrainingCallbackSignature(
  rawBody: string,
  signatureHeader: string | undefined,
  secret: string,
): boolean {
  if (!signatureHeader || !secret) {
    return false;
  }
  const provided = signatureHeader.trim();
  if (!provided) {
    return false;
  }

  const expected = signTrainingCallbackPayload(rawBody, secret);
  const providedByteLen = Buffer.byteLength(provided, "utf8");
  const expectedByteLen = Buffer.byteLength(expected, "utf8");
  if (providedByteLen !== expectedByteLen) {
    return false;
  }

  const providedBuf = Buffer.from(provided, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function parseHyperparams(run: TrainingRunRecordLike): Record<string, unknown> {
  if (run.hyperparams && typeof run.hyperparams === "object" && !Array.isArray(run.hyperparams)) {
    return run.hyperparams;
  }
  if (typeof run.hyperparams_json === "string" && run.hyperparams_json.trim()) {
    try {
      const parsed: unknown = JSON.parse(run.hyperparams_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      // fall back to empty object
    }
  }
  return {};
}

/**
 * Dispatches training runs to an external GPU/Slurm/Ray/Modal/K8s worker orchestrator
 * via signed HTTP POST webhook.
 */
export class WebhookTrainingOrchestrator implements TrainingRunOrchestrator {
  readonly name = "webhook";
  private readonly webhookUrl: string;
  private readonly secret: string | undefined;
  private readonly fetchFn: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: WebhookTrainingOrchestratorOptions) {
    const trimmedUrl = options.webhookUrl?.trim();
    if (!trimmedUrl) {
      throw new Error("WebhookTrainingOrchestrator requires a non-empty webhookUrl.");
    }
    this.webhookUrl = trimmedUrl;
    this.secret = options.secret?.trim() || undefined;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.timeoutMs =
      typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
        ? Math.floor(options.timeoutMs)
        : 15_000;
  }

  async submit(run: TrainingRunRecordLike, plan: Record<string, unknown>): Promise<TrainingOrchestrationSubmitResult> {
    const runUid = run.run_uid ?? run.runUid ?? "";
    const modelName = run.model_name !== undefined ? run.model_name : (run.modelName ?? null);
    const recipeName = run.recipe_name ?? run.recipeName ?? "";
    const recipeVersion = run.recipe_version ?? run.recipeVersion ?? "";
    const spaceId = run.space_id !== undefined ? run.space_id : (run.spaceId ?? null);
    const hyperparams = parseHyperparams(run);

    const payload = {
      runUid,
      modelName,
      recipeName,
      recipeVersion,
      backend: run.backend,
      spaceId,
      hyperparams,
      dispatchPlan: plan,
    };
    const rawBody = JSON.stringify(payload);

    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    if (this.secret) {
      headers["X-Training-Signature"] = signTrainingCallbackPayload(rawBody, this.secret);
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    let response: globalThis.Response;
    try {
      response = await this.fetchFn(this.webhookUrl, {
        method: "POST",
        headers,
        body: rawBody,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }

    const text = await response.text();
    if (!response.ok) {
      const snippet = text.trim().slice(0, 400);
      throw new Error(`Training orchestrator webhook returned HTTP ${response.status}${snippet ? `: ${snippet}` : ""}`);
    }

    let parsed: Record<string, unknown> = {};
    if (text.trim()) {
      try {
        const jsonVal: unknown = JSON.parse(text);
        if (jsonVal && typeof jsonVal === "object" && !Array.isArray(jsonVal)) {
          parsed = jsonVal as Record<string, unknown>;
        }
      } catch {
        // Non-JSON 2xx response still counts as accepted submission
      }
    }

    const externalJobId =
      typeof parsed["externalJobId"] === "string" && parsed["externalJobId"].trim()
        ? parsed["externalJobId"].trim()
        : typeof parsed["jobId"] === "string" && parsed["jobId"].trim()
          ? parsed["jobId"].trim()
          : "";
    const status: "running" | "queued" = parsed["status"] === "queued" ? "queued" : "running";

    return {
      externalJobId,
      status,
      dryRun: false,
      dispatched: true,
      orchestratorName: this.name,
      ...(Object.keys(parsed).length > 0 ? { detail: parsed } : {}),
    };
  }
}

/**
 * Default non-dispatched orchestrator used when no external webhook or Slurm runner is active.
 */
export class DryRunTrainingOrchestrator implements TrainingRunOrchestrator {
  readonly name = "dry-run";

  async submit(
    _run: TrainingRunRecordLike,
    _plan: Record<string, unknown>,
  ): Promise<TrainingOrchestrationSubmitResult> {
    return {
      externalJobId: "",
      status: "queued",
      dryRun: true,
      dispatched: false,
      orchestratorName: this.name,
    };
  }
}

/**
 * Resolves the active `TrainingRunOrchestrator` from environment configuration.
 */
export function resolveTrainingOrchestratorFromEnv(): TrainingRunOrchestrator {
  const webhookUrl = process.env["TRAINING_ORCHESTRATOR_WEBHOOK_URL"]?.trim();
  if (webhookUrl) {
    const secret =
      process.env["TRAINING_ORCHESTRATOR_SECRET"]?.trim() ||
      process.env["TRAINING_CALLBACK_SECRET"]?.trim() ||
      undefined;
    return new WebhookTrainingOrchestrator({
      webhookUrl,
      ...(secret ? { secret } : {}),
    });
  }
  return new DryRunTrainingOrchestrator();
}
