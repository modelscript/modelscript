// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Typed client helpers for the ModelScript Hub RLVR REST API (`/api/v1/rlvr`).
 */

import { getCsrfHeaders } from "./client";

export type RlvrExportFormat = "inspect_ai" | "harbor" | "hf_dataset";

export interface RlvrPublicKeyResponse {
  keyId: string;
  algorithm: string;
  publicKeyPem: string;
}

export interface RlvrVerificationCertificate {
  certificateId: string;
  verdictSha256: string;
  manifestSha256: string;
  timestampMs: number;
  keyId: string;
  algorithm: string;
  signatureBase64: string;
}

export interface RlvrCertificatePayloadData {
  certificateId: string;
  verdictSha256: string;
  manifestSha256: string;
  envId: string;
  modelId: string;
  seed: number;
  reward: number;
  hardPass: boolean;
  timestampMs: number;
}

export interface RlvrVerifyCertificateResponse {
  valid: boolean;
  reason?: string;
  certificateId?: string;
  keyId?: string;
  algorithm?: string;
  payload?: RlvrCertificatePayloadData;
  error?: string;
}

export type RlvrEvalJobStatus = "queued" | "running" | "completed" | "failed";

export interface RlvrEvalJobGateDiagnostic {
  code?: string;
  severity?: string;
  file?: string;
  line?: number;
  message: string;
}

export interface RlvrEvalJobGateSummary {
  gateId: string;
  gate: number;
  kind: string;
  passed: boolean;
  score: number;
  weight: number;
  elapsedMs: number;
  diagnostics: RlvrEvalJobGateDiagnostic[];
}

export interface RlvrEvalJobResult {
  passed: boolean;
  hardPass: boolean;
  reward: number;
  failedGate: string | null;
  stlMargin: number | null;
  gates: RlvrEvalJobGateSummary[];
  certificate: RlvrVerificationCertificate;
}

export interface RlvrEvalJob {
  jobId: string;
  envId: string;
  modelId: string;
  seed: number;
  turns: number;
  status: RlvrEvalJobStatus;
  createdAtMs: number;
  updatedAtMs: number;
  startedAtMs?: number;
  completedAtMs?: number;
  result?: RlvrEvalJobResult;
  error?: string;
}

export type RlvrSubmissionPayload =
  | string
  | { files: Record<string, string> }
  | { code: string }
  | { source: string }
  | { content: string }
  | Record<string, string>;

export interface RlvrEnqueueEvalJobPayload {
  envId: string;
  modelId?: string;
  seed?: number;
  turns?: number;
  submission: RlvrSubmissionPayload;
}

export interface RlvrExportedArtifact {
  format: RlvrExportFormat;
  schemaVersion?: string;
  envId?: string;
  name?: string;
  version?: string;
  modality?: string;
  manifestSha256?: string;
  prompt?: string;
  publicFiles?: Record<string, string>;
  editableFiles?: string[];
  publicParams?: Record<string, unknown>;
  rows?: Record<string, unknown>[];
  [key: string]: unknown;
}

export interface RlvrExportFileDetails {
  filename: string;
  mimeType: string;
  serialized: string;
}

export type RlvrBenchmarkSplit = "train" | "val" | "sealed_test";
export type RlvrBenchmarkDifficulty = "easy" | "medium" | "hard" | "frontier";
export type RlvrBenchmarkSuite = "v1" | "all";

export interface RlvrBenchmarkTask {
  taskId: string;
  envId?: string;
  family: string;
  dialect: string;
  seed: number;
  split: string;
  difficulty: string;
  suite?: string;
  description: string;
  title?: string;
  tags?: string[];
  [key: string]: unknown;
}

export interface RlvrBenchmarkFilter {
  split?: string;
  difficulty?: string;
  dialect?: string;
  family?: string;
  suite?: string;
  limit?: number;
  offset?: number;
}

export interface RlvrBenchmarksResponse {
  total: number;
  count?: number;
  limit?: number;
  offset?: number;
  suite?: string;
  tasks: RlvrBenchmarkTask[];
}

export interface RlvrLeaderboardEntry {
  envId: string;
  modelId: string;
  seed: number;
  turns: number;
  reward: number;
  hardPass: boolean;
  certified: boolean;
  certificate: RlvrVerificationCertificate;
  timestampMs: number;
}

export interface RlvrLeaderboardFilter {
  envId?: string;
  certifiedOnly?: boolean;
  limit?: number;
}

export interface RlvrLeaderboardResponse {
  leaderboard: RlvrLeaderboardEntry[];
  total: number;
}

export class RlvrHubApiError extends Error {
  readonly status: number;
  readonly body: unknown;

  constructor(message: string, status: number, body?: unknown) {
    super(message);
    this.name = "RlvrHubApiError";
    this.status = status;
    this.body = body;
  }
}

function buildRlvrUrl(path: string, baseUrl = ""): string {
  const normalizedBase = baseUrl.trim().replace(/\/+$/, "");
  return `${normalizedBase}${path}`;
}

function extractErrorMessage(body: unknown, status: number, statusText: string): string {
  if (typeof body === "object" && body !== null) {
    const rec = body as Record<string, unknown>;
    if (typeof rec.error === "string" && rec.error.trim().length > 0) {
      return rec.error.trim();
    }
    if (typeof rec.reason === "string" && rec.reason.trim().length > 0) {
      return rec.reason.trim();
    }
    if (typeof rec.message === "string" && rec.message.trim().length > 0) {
      return rec.message.trim();
    }
  }
  const suffix = statusText ? ` ${statusText}` : "";
  return `RLVR Hub API request failed with HTTP ${status}${suffix}`;
}

async function requestRlvrJson<T>(url: string, init: RequestInit): Promise<T> {
  const res = await fetch(url, {
    credentials: "include",
    ...init,
  });
  let parsedBody: unknown = null;
  try {
    parsedBody = await res.json();
  } catch {
    parsedBody = null;
  }

  if (!res.ok) {
    throw new RlvrHubApiError(extractErrorMessage(parsedBody, res.status, res.statusText), res.status, parsedBody);
  }

  return parsedBody as T;
}

function sanitizeFilenameSegment(segment: string, fallback: string): string {
  const cleaned = segment
    .trim()
    .replace(/^@/, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned || fallback;
}

/**
 * Fetch the Hub's active Ed25519 signing public key metadata.
 */
export async function fetchRlvrPublicKey(baseUrl = "", signal?: AbortSignal): Promise<RlvrPublicKeyResponse> {
  return requestRlvrJson<RlvrPublicKeyResponse>(buildRlvrUrl("/api/v1/rlvr/public-key", baseUrl), {
    method: "GET",
    headers: { Accept: "application/json" },
    ...(signal ? { signal } : {}),
  });
}

/**
 * Verify a previously issued RLVR evaluation certificate by ID.
 */
export async function verifyRlvrCertificate(
  certificateId: string,
  baseUrl = "",
  signal?: AbortSignal,
): Promise<RlvrVerifyCertificateResponse> {
  return requestRlvrJson<RlvrVerifyCertificateResponse>(buildRlvrUrl("/api/v1/rlvr/verify-certificate", baseUrl), {
    method: "POST",
    credentials: "include",
    headers: getCsrfHeaders({
      "Content-Type": "application/json",
      Accept: "application/json",
    }),
    body: JSON.stringify({ certificateId }),
    ...(signal ? { signal } : {}),
  });
}

/**
 * Enqueue an asynchronous sealed evaluation job on the Hub.
 */
export async function enqueueRlvrEvalJob(
  payload: RlvrEnqueueEvalJobPayload,
  baseUrl = "",
  signal?: AbortSignal,
): Promise<RlvrEvalJob> {
  return requestRlvrJson<RlvrEvalJob>(buildRlvrUrl("/api/v1/rlvr/eval-jobs", baseUrl), {
    method: "POST",
    credentials: "include",
    headers: getCsrfHeaders({
      "Content-Type": "application/json",
      Accept: "application/json",
    }),
    body: JSON.stringify(payload),
    ...(signal ? { signal } : {}),
  });
}

/**
 * Poll the status and optional signed result of an async evaluation job.
 */
export async function getRlvrEvalJob(jobId: string, baseUrl = "", signal?: AbortSignal): Promise<RlvrEvalJob> {
  return requestRlvrJson<RlvrEvalJob>(buildRlvrUrl(`/api/v1/rlvr/eval-jobs/${encodeURIComponent(jobId)}`, baseUrl), {
    method: "GET",
    headers: { Accept: "application/json" },
    ...(signal ? { signal } : {}),
  });
}

/**
 * Export a strictly redacted RLVR environment artifact in Inspect AI, Harbor, or HF Dataset format.
 */
export async function exportRlvrEnv(
  org: string,
  name: string,
  format: RlvrExportFormat,
  baseUrl = "",
  signal?: AbortSignal,
): Promise<RlvrExportedArtifact> {
  const path = `/api/v1/rlvr/envs/${encodeURIComponent(org)}/${encodeURIComponent(name)}/export?format=${encodeURIComponent(format)}`;
  return requestRlvrJson<RlvrExportedArtifact>(buildRlvrUrl(path, baseUrl), {
    method: "GET",
    headers: { Accept: "application/json" },
    ...(signal ? { signal } : {}),
  });
}

/**
 * Compute download/clipboard file metadata and serialized artifact content for an exported RLVR environment.
 */
export function getExportFileDetails(
  org: string,
  name: string,
  format: RlvrExportFormat,
  data: unknown,
): RlvrExportFileDetails {
  const safeOrg = sanitizeFilenameSegment(org, "org");
  const safeName = sanitizeFilenameSegment(name, "env");
  const baseSlug = `${safeOrg}-${safeName}`;

  if (format === "hf_dataset") {
    const rows =
      typeof data === "object" && data !== null && Array.isArray((data as { rows?: unknown[] }).rows)
        ? (data as { rows: unknown[] }).rows
        : Array.isArray(data)
          ? data
          : [data];
    const serialized = rows.length > 0 ? `${rows.map((row) => JSON.stringify(row)).join("\n")}\n` : "";
    return {
      filename: `${baseSlug}.hf-dataset.jsonl`,
      mimeType: "application/x-ndjson;charset=utf-8",
      serialized,
    };
  }

  const suffix = format === "harbor" ? "harbor.json" : "inspect-ai.json";
  return {
    filename: `${baseSlug}.${suffix}`,
    mimeType: "application/json;charset=utf-8",
    serialized: JSON.stringify(data, null, 2),
  };
}

/**
 * Fetch benchmark suite tasks from `GET /api/v1/rlvr/benchmarks` with optional filters.
 */
export async function fetchRlvrBenchmarks(
  filter: RlvrBenchmarkFilter = {},
  baseUrl = "",
  signal?: AbortSignal,
): Promise<RlvrBenchmarksResponse> {
  const params = new URLSearchParams();
  const stringParams: Array<keyof Pick<RlvrBenchmarkFilter, "split" | "difficulty" | "dialect" | "family" | "suite">> =
    ["split", "difficulty", "dialect", "family", "suite"];

  for (const key of stringParams) {
    const value = filter[key];
    if (typeof value === "string" && value.trim().length > 0) {
      params.set(key, value.trim());
    }
  }

  if (typeof filter.limit === "number" && Number.isFinite(filter.limit)) {
    params.set("limit", String(filter.limit));
  }
  if (typeof filter.offset === "number" && Number.isFinite(filter.offset)) {
    params.set("offset", String(filter.offset));
  }

  const query = params.toString();
  const path = query ? `/api/v1/rlvr/benchmarks?${query}` : "/api/v1/rlvr/benchmarks";

  const raw = await requestRlvrJson<unknown>(buildRlvrUrl(path, baseUrl), {
    method: "GET",
    headers: { Accept: "application/json" },
    ...(signal ? { signal } : {}),
  });

  if (Array.isArray(raw)) {
    const tasks = raw as RlvrBenchmarkTask[];
    return { total: tasks.length, tasks };
  }

  if (typeof raw === "object" && raw !== null) {
    const rec = raw as Record<string, unknown>;
    const tasks = Array.isArray(rec.tasks)
      ? (rec.tasks as RlvrBenchmarkTask[])
      : Array.isArray(rec.benchmarks)
        ? (rec.benchmarks as RlvrBenchmarkTask[])
        : Array.isArray(rec.items)
          ? (rec.items as RlvrBenchmarkTask[])
          : [];
    const total = typeof rec.total === "number" && Number.isFinite(rec.total) ? rec.total : tasks.length;
    return {
      ...(rec as Partial<RlvrBenchmarksResponse>),
      total,
      tasks,
    };
  }

  return { total: 0, tasks: [] };
}

/**
 * Fetch certified RLVR leaderboard entries from `GET /api/v1/rlvr/leaderboard`.
 */
export async function fetchRlvrLeaderboard(
  filter: RlvrLeaderboardFilter = {},
  baseUrl = "",
  signal?: AbortSignal,
): Promise<RlvrLeaderboardResponse> {
  const params = new URLSearchParams();
  if (typeof filter.envId === "string" && filter.envId.trim().length > 0) {
    params.set("envId", filter.envId.trim());
  }
  if (filter.certifiedOnly === true) {
    params.set("certifiedOnly", "true");
  }
  if (typeof filter.limit === "number" && Number.isFinite(filter.limit) && filter.limit >= 0) {
    params.set("limit", String(Math.trunc(filter.limit)));
  }

  const query = params.toString();
  const path = query ? `/api/v1/rlvr/leaderboard?${query}` : "/api/v1/rlvr/leaderboard";

  const raw = await requestRlvrJson<unknown>(buildRlvrUrl(path, baseUrl), {
    method: "GET",
    headers: { Accept: "application/json" },
    ...(signal ? { signal } : {}),
  });

  if (Array.isArray(raw)) {
    const leaderboard = raw as RlvrLeaderboardEntry[];
    return { leaderboard, total: leaderboard.length };
  }

  if (typeof raw === "object" && raw !== null) {
    const rec = raw as Record<string, unknown>;
    const leaderboard = Array.isArray(rec.leaderboard)
      ? (rec.leaderboard as RlvrLeaderboardEntry[])
      : Array.isArray(rec.entries)
        ? (rec.entries as RlvrLeaderboardEntry[])
        : Array.isArray(rec.items)
          ? (rec.items as RlvrLeaderboardEntry[])
          : [];
    const total = typeof rec.total === "number" && Number.isFinite(rec.total) ? rec.total : leaderboard.length;
    return { leaderboard, total };
  }

  return { leaderboard: [], total: 0 };
}
