// SPDX-License-Identifier: AGPL-3.0-or-later

import path from "node:path";
import { logger } from "../../../util/logger.js";
import { calculateCostCredits, getComputeProfile } from "../compute-profiles.js";
import type {
  ComputeProfile,
  HpcDriver,
  HpcJobSpec,
  HpcJobState,
  HpcSubmissionResult,
  HpcUsageMetrics,
} from "../hpc-types.js";

export interface SidecarDriverOptions {
  baseUrl?: string | undefined;
  token?: string | undefined;
  requestTimeoutMs?: number | undefined;
  fetchFn?: typeof fetch | undefined;
}

interface SidecarHealthResponse {
  status?: string | undefined;
  activeJobs?: number | undefined;
  scratchRoot?: string | undefined;
}

interface SidecarSubmitResponse {
  jobId?: string | undefined;
  state?: string | undefined;
  startedAt?: string | undefined;
}

interface SidecarJobStatusPayload {
  jobId?: string | undefined;
  state?: string | undefined;
  exitCode?: number | null | undefined;
  wallClockSeconds?: number | undefined;
  startedAt?: string | undefined;
  finishedAt?: string | null | undefined;
}

interface SidecarCancelResponse {
  cancelled?: boolean | undefined;
}

const VALID_STATES = new Set<HpcJobState>(["PENDING", "RUNNING", "COMPLETED", "FAILED", "CANCELLED"]);

/**
 * HPC driver that dispatches simulation jobs to an isolated HTTP sandbox
 * sidecar (`sidecar-server.ts`) instead of executing untrusted code inside
 * the API process.
 */
export class SidecarDriver implements HpcDriver {
  readonly type = "sidecar" as const;
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly requestTimeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: SidecarDriverOptions = {}) {
    const rawBaseUrl = (options.baseUrl ?? process.env["SIM_SIDECAR_URL"] ?? "http://localhost:8090").trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawBaseUrl);
    } catch {
      throw new Error(`Invalid SidecarDriver baseUrl: ${rawBaseUrl}`);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`SidecarDriver baseUrl must use http:// or https:// protocol (got ${parsedUrl.protocol})`);
    }

    this.baseUrl = rawBaseUrl.replace(/\/+$/, "");
    this.token = (options.token ?? process.env["SIM_SIDECAR_TOKEN"] ?? "").trim();

    const hostLower = parsedUrl.hostname.toLowerCase();
    const isInternalService = !hostLower.includes(".") && hostLower.length > 0;
    const isLoopback =
      hostLower === "localhost" ||
      hostLower === "127.0.0.1" ||
      hostLower === "::1" ||
      hostLower === "[::1]" ||
      /^127\.\d+\.\d+\.\d+$/.test(hostLower);
    if (
      process.env["NODE_ENV"] === "production" &&
      this.token &&
      parsedUrl.protocol !== "https:" &&
      !isLoopback &&
      !isInternalService
    ) {
      throw new Error(
        "SidecarDriver requires https:// (or loopback/internal-service http://) in production when an authentication token is configured",
      );
    }

    this.requestTimeoutMs = options.requestTimeoutMs ?? 10_000;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
  }

  private assertSafeNativeJobId(nativeJobId: string): string {
    const trimmed = String(nativeJobId).trim();
    if (!/^[a-zA-Z0-9_.-]{1,128}$/.test(trimmed) || trimmed.startsWith("-") || trimmed.includes("..")) {
      throw new Error(`Invalid Sidecar nativeJobId: ${nativeJobId}`);
    }
    return trimmed;
  }

  private getHeaders(includeAuth = true): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (includeAuth && this.token) {
      headers["Authorization"] = `Bearer ${this.token}`;
    }
    return headers;
  }

  private async request<T>(
    endpoint: string,
    method = "GET",
    body?: unknown,
    includeAuth = true,
  ): Promise<{ status: number; data: T }> {
    const url = `${this.baseUrl}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;
    const init: RequestInit = {
      method,
      headers: this.getHeaders(includeAuth),
      signal: AbortSignal.timeout(this.requestTimeoutMs),
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }

    const res = await this.fetchFn(url, init);
    const text = await res.text();
    let data: Record<string, unknown> = {};
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      data = { rawText: text };
    }

    if (!res.ok) {
      const errorMsg =
        (typeof data["error"] === "string" && data["error"]) ||
        `Sidecar API error: HTTP ${res.status} (${method} ${endpoint})`;
      throw new Error(errorMsg);
    }

    return { status: res.status, data: data as T };
  }

  public async submit(spec: HpcJobSpec): Promise<HpcSubmissionResult> {
    const safeJobId = this.assertSafeNativeJobId(spec.jobId);
    const maxWallClockSeconds =
      spec.resources.maxWallClockSeconds ??
      (spec.resources.timeLimitMinutes ? spec.resources.timeLimitMinutes * 60 : undefined);

    const payload = {
      jobId: safeJobId,
      command: spec.command,
      args: spec.args,
      workingDir: spec.workingDir,
      env: spec.env,
      maxWallClockSeconds,
    };

    const res = await this.request<SidecarSubmitResponse>("/jobs", "POST", payload);
    const nativeJobId = this.assertSafeNativeJobId(res.data.jobId || safeJobId);
    const profile = getComputeProfile(spec.profileId);

    return {
      nativeJobId,
      driverType: "sidecar",
      allocatedResources: spec.resources,
      estimatedCreditsPerHour: profile.costCreditsPerHour,
    };
  }

  public async pollStatus(nativeJobId: string): Promise<{ state: HpcJobState; exitCode?: number | undefined }> {
    const safeId = this.assertSafeNativeJobId(nativeJobId);
    const res = await this.request<SidecarJobStatusPayload>(`/jobs/${encodeURIComponent(safeId)}`, "GET");
    const rawState = (res.data.state || "").toUpperCase() as HpcJobState;
    const state: HpcJobState = VALID_STATES.has(rawState) ? rawState : "FAILED";
    const exitCode = typeof res.data.exitCode === "number" ? res.data.exitCode : undefined;
    return { state, exitCode };
  }

  public async cancel(nativeJobId: string): Promise<boolean> {
    try {
      const safeId = this.assertSafeNativeJobId(nativeJobId);
      const res = await this.request<SidecarCancelResponse>(`/jobs/${encodeURIComponent(safeId)}`, "DELETE");
      return Boolean(res.data.cancelled);
    } catch (err) {
      logger.warn(`[SidecarDriver] Failed to cancel job ${nativeJobId}`, { error: err });
      return false;
    }
  }

  public async getMetrics(nativeJobId: string, _workingDir: string, profile: ComputeProfile): Promise<HpcUsageMetrics> {
    try {
      const safeId = this.assertSafeNativeJobId(nativeJobId);
      const res = await this.request<SidecarJobStatusPayload>(`/jobs/${encodeURIComponent(safeId)}`, "GET");
      const wallClockSeconds =
        typeof res.data.wallClockSeconds === "number" && Number.isFinite(res.data.wallClockSeconds)
          ? Math.max(0, res.data.wallClockSeconds)
          : 0;
      const cpus = profile.cpus || 1;
      const costCredits = calculateCostCredits(wallClockSeconds, profile);

      return {
        wallClockSeconds,
        cpuCoreSeconds: wallClockSeconds * cpus,
        peakMemoryMb: profile.memoryMb,
        gpuSeconds: profile.gpus ? wallClockSeconds * profile.gpus : 0,
        costCredits,
        nativeJobId: safeId,
        exitCode: typeof res.data.exitCode === "number" ? res.data.exitCode : undefined,
      };
    } catch (err) {
      logger.warn(`[SidecarDriver] Failed to fetch metrics for job ${nativeJobId}`, { error: err });
      return {
        wallClockSeconds: 0,
        cpuCoreSeconds: 0,
        peakMemoryMb: 0,
        costCredits: 0,
        nativeJobId,
        exitCode: -1,
      };
    }
  }

  public getLogPath(nativeJobId: string, workingDir: string): string {
    this.assertSafeNativeJobId(nativeJobId);
    const resolvedDir = path.resolve(workingDir);
    const resolvedLog = path.resolve(resolvedDir, "output.log");
    const rootWithSep = resolvedDir.endsWith(path.sep) ? resolvedDir : resolvedDir + path.sep;
    if (!resolvedLog.startsWith(rootWithSep)) {
      throw new Error(`Unsafe log path detected for Sidecar job ${nativeJobId}`);
    }
    return resolvedLog;
  }

  public async healthCheck(): Promise<{ ok: boolean; details?: string | undefined }> {
    try {
      const res = await this.request<SidecarHealthResponse>("/health", "GET", undefined, false);
      const ok = res.data.status === "ok";
      const activeJobs = typeof res.data.activeJobs === "number" ? res.data.activeJobs : 0;
      return {
        ok,
        details: ok
          ? `SidecarDriver healthy (${activeJobs} active, scratch=${res.data.scratchRoot ?? "unknown"})`
          : `SidecarDriver degraded (status=${res.data.status ?? "unknown"})`,
      };
    } catch (err) {
      return {
        ok: false,
        details: err instanceof Error ? err.message : "Sidecar unreachable",
      };
    }
  }
}
