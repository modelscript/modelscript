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
import { generateSbatchScript, sanitizeUserEnv } from "../sbatch-generator.js";

export interface SlurmRestOptions {
  baseUrl: string; // e.g. "http://localhost:6820" or "https://slurm.cluster.internal"
  apiVersion?: "v0.0.38" | "v0.0.39" | "v0.0.40" | string | undefined; // default: "v0.0.39"
  jwtToken?: string | undefined; // Slurm JWT auth token
  username?: string | undefined; // Slurm user name (default: "slurm")
  timeoutMs?: number | undefined; // HTTP timeout in ms (default: 10000)
  fetchFn?: typeof fetch | undefined; // Injectable fetch for unit tests
}

export interface SlurmPartitionInfo {
  name: string;
  state: string;
  totalNodes: number;
  totalCpus: number;
  maxTimeMinutes: number;
  defaultMemoryMb?: number | undefined;
}

export interface SlurmNodeInfo {
  name: string;
  state: string;
  cpus: number;
  realMemoryMb: number;
  partitions: string[];
}

interface SlurmJobEntry {
  job_state?: string | string[] | undefined;
  exit_code?: number | { return_code?: number | undefined } | undefined;
  time?: { elapsed?: number | undefined; total_cpu?: number | undefined } | undefined;
  time_elapsed?: number | undefined;
  start_time?: number | undefined;
  end_time?: number | undefined;
  job_resources?: { allocated_cpus?: number | undefined; allocated_memory?: number | undefined } | undefined;
  cpus?: number | undefined;
  memory?: { max_rss?: number | undefined } | undefined;
}

interface SlurmJobPollResponse extends SlurmJobEntry {
  jobs?: SlurmJobEntry[] | undefined;
  job?: SlurmJobEntry | undefined;
}

interface SlurmRawPartition {
  name: string;
  partition?: { state?: string | undefined } | undefined;
  state?: string | undefined;
  nodes?: { total?: number | undefined } | undefined;
  total_nodes?: number | undefined;
  cpus?: { total?: number | undefined } | undefined;
  total_cpus?: number | undefined;
  maximum_time?: { minutes?: number | undefined } | undefined;
  max_time?: number | undefined;
  memory?: { default?: number | undefined } | undefined;
  default_memory_mb?: number | undefined;
}

interface SlurmRawNode {
  name: string;
  state?: string | string[] | undefined;
  cpus?: number | undefined;
  real_memory?: number | undefined;
  partitions?: string[] | undefined;
}

/**
 * Slurm HPC Cluster Driver communicating via the official Slurm REST API daemon (slurmrestd).
 * Supports JWT authentication and OpenAPI endpoints (v0.0.38, v0.0.39, v0.0.40).
 */
export class SlurmRestDriver implements HpcDriver {
  readonly type = "slurm-rest" as const;
  private readonly baseUrl: string;
  private readonly apiVersion: string;
  private readonly jwtToken?: string | undefined;
  private readonly username: string;
  private readonly timeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: SlurmRestOptions) {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(options.baseUrl);
    } catch {
      throw new Error(`Invalid SlurmRestDriver baseUrl: ${options.baseUrl}`);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`SlurmRestDriver baseUrl must use http:// or https:// protocol (got ${parsedUrl.protocol})`);
    }
    this.jwtToken = options.jwtToken || process.env["SLURM_JWT_TOKEN"];
    if (process.env["NODE_ENV"] === "production" && this.jwtToken && parsedUrl.protocol !== "https:") {
      throw new Error("SlurmRestDriver requires https:// baseUrl in production when sending JWT tokens.");
    }
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiVersion = options.apiVersion || "v0.0.39";
    this.username = options.username || process.env["SLURM_USER"] || "slurm";
    this.timeoutMs = options.timeoutMs ?? 10000;
    this.fetchFn = options.fetchFn || globalThis.fetch;
  }

  private assertSafeNativeJobId(nativeJobId: string): string {
    const trimmed = String(nativeJobId).trim();
    if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(trimmed) || trimmed.startsWith("-") || trimmed.includes("..")) {
      throw new Error(`Invalid Slurm REST nativeJobId: ${nativeJobId}`);
    }
    return trimmed;
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      "X-SLURM-USER-NAME": this.username,
    };
    if (this.jwtToken) {
      headers["X-SLURM-USER-TOKEN"] = this.jwtToken;
      headers["Authorization"] = `Bearer ${this.jwtToken}`;
    }
    return headers;
  }

  private async request<T = Record<string, unknown>>(
    endpoint: string,
    method = "GET",
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const url = `${this.baseUrl}/slurm/${this.apiVersion}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;
    const requestInit: RequestInit = {
      method,
      headers: this.getHeaders(),
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (body !== undefined) {
      requestInit.body = JSON.stringify(body);
    }
    const res = await this.fetchFn(url, requestInit);

    const text = await res.text();
    let data: Record<string, unknown> & {
      errors?: { error?: string | undefined }[] | undefined;
      error?: string | undefined;
    } = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = { rawText: text };
    }

    if (!res.ok) {
      const errorMsg =
        data.errors?.[0]?.error || data.error || `Slurm REST API error: HTTP ${res.status} (${method} ${endpoint})`;
      throw new Error(errorMsg);
    }

    return { status: res.status, data: data as unknown as T };
  }

  public async submit(spec: HpcJobSpec): Promise<HpcSubmissionResult> {
    const sbatchScript = generateSbatchScript(spec);
    const nodes = Math.max(1, Math.floor(spec.resources.nodes ?? 1));
    const tasksPerNode = Math.max(1, Math.floor(spec.resources.tasksPerNode ?? 1));
    const safeEnv = sanitizeUserEnv(spec.env);

    const payload = {
      script: sbatchScript,
      job: {
        name: spec.name,
        current_working_directory: spec.workingDir,
        standard_output: "slurm-%j.out",
        standard_error: "slurm-%j.err",
        partition: spec.resources.partition,
        tasks: nodes * tasksPerNode,
        cpus_per_task: spec.resources.cpusPerTask ?? 1,
        nodes: spec.resources.nodes ? [nodes, nodes] : undefined,
        memory_per_node: spec.resources.memoryMb,
        time_limit: spec.resources.timeLimitMinutes,
        environment: safeEnv,
      },
    };

    const res = await this.request<{
      job_id?: string | number | undefined;
      jobs?: { job_id?: string | number | undefined }[] | undefined;
      job_submit_response?: { job_id?: string | number | undefined } | undefined;
    }>("/job/submit", "POST", payload);

    // Parse job_id from various Slurm REST formats:
    // Format A: { job_id: 12345 }
    // Format B: { jobs: [{ job_id: 12345 }] }
    // Format C: { job_submit_response: { job_id: 12345 } }
    let nativeJobId: string | undefined;

    if (res.data.job_id) {
      nativeJobId = String(res.data.job_id);
    } else if (Array.isArray(res.data.jobs) && res.data.jobs[0]?.job_id) {
      nativeJobId = String(res.data.jobs[0].job_id);
    } else if (res.data.job_submit_response?.job_id) {
      nativeJobId = String(res.data.job_submit_response.job_id);
    }

    if (!nativeJobId) {
      throw new Error(`Failed to parse job_id from Slurm REST response: ${JSON.stringify(res.data)}`);
    }

    const safeNativeJobId = this.assertSafeNativeJobId(nativeJobId);
    const profile = getComputeProfile(spec.profileId);

    return {
      nativeJobId: safeNativeJobId,
      driverType: "slurm-rest",
      allocatedResources: spec.resources,
      estimatedCreditsPerHour: profile.costCreditsPerHour,
    };
  }

  public async pollStatus(nativeJobId: string): Promise<{ state: HpcJobState; exitCode?: number | undefined }> {
    const safeId = this.assertSafeNativeJobId(nativeJobId);
    const res = await this.request<SlurmJobPollResponse>(`/job/${encodeURIComponent(safeId)}`, "GET");
    const job: SlurmJobEntry | undefined = Array.isArray(res.data.jobs) ? res.data.jobs[0] : res.data.job || res.data;

    if (!job) {
      return { state: "FAILED", exitCode: -1 };
    }

    // Slurm REST represents state either as string or array of strings, e.g. ["RUNNING"] or "RUNNING"
    let rawState = "";
    if (Array.isArray(job.job_state)) {
      rawState = (job.job_state[0] || "").toUpperCase();
    } else if (typeof job.job_state === "string") {
      rawState = job.job_state.toUpperCase();
    }

    let state: HpcJobState = "FAILED";
    if (rawState.includes("COMPLETED")) {
      state = "COMPLETED";
    } else if (rawState.includes("RUNNING") || rawState.includes("COMPLETING")) {
      state = "RUNNING";
    } else if (rawState.includes("PENDING") || rawState.includes("CONFIGURING")) {
      state = "PENDING";
    } else if (rawState.includes("CANCELLED")) {
      state = "CANCELLED";
    } else {
      state = "FAILED";
    }

    // Exit code extraction
    let exitCode: number | undefined;
    if (typeof job.exit_code === "number") {
      exitCode = job.exit_code;
    } else if (typeof job.exit_code?.return_code === "number") {
      exitCode = job.exit_code.return_code;
    }

    return { state, exitCode };
  }

  public async cancel(nativeJobId: string): Promise<boolean> {
    try {
      const safeId = this.assertSafeNativeJobId(nativeJobId);
      await this.request(`/job/${encodeURIComponent(safeId)}`, "DELETE");
      return true;
    } catch (err) {
      logger.warn(`[SlurmRestDriver] Failed to cancel job ${nativeJobId}`, { error: err });
      return false;
    }
  }

  public async getMetrics(nativeJobId: string, _workingDir: string, profile: ComputeProfile): Promise<HpcUsageMetrics> {
    try {
      const safeId = this.assertSafeNativeJobId(nativeJobId);
      const res = await this.request<SlurmJobPollResponse>(`/job/${encodeURIComponent(safeId)}`, "GET");
      const job: SlurmJobEntry | undefined = Array.isArray(res.data.jobs) ? res.data.jobs[0] : res.data.job || res.data;

      if (!job) {
        return {
          wallClockSeconds: 0,
          cpuCoreSeconds: 0,
          peakMemoryMb: 0,
          costCredits: 0,
          nativeJobId: safeId,
          exitCode: -1,
        };
      }

      // Parse time fields
      const elapsedSeconds =
        job.time?.elapsed ||
        job.time_elapsed ||
        (job.end_time && job.start_time ? Math.max(0, job.end_time - job.start_time) : 0);

      // CPU time = elapsed * alloc_cpus or total_cpu
      const allocCpus = job.job_resources?.allocated_cpus || job.cpus || profile.cpus || 1;
      const cpuCoreSeconds = job.time?.total_cpu || elapsedSeconds * allocCpus;

      // Peak memory: max_rss is in bytes; allocated_memory and profile.memoryMb are already in MB
      let peakMemoryMb: number;
      if (job.memory?.max_rss && job.memory.max_rss > 0) {
        peakMemoryMb = Math.round(job.memory.max_rss / (1024 * 1024));
      } else if (job.job_resources?.allocated_memory && job.job_resources.allocated_memory > 0) {
        peakMemoryMb = Math.round(job.job_resources.allocated_memory);
      } else {
        peakMemoryMb = profile.memoryMb;
      }

      const costCredits = calculateCostCredits(elapsedSeconds, profile);

      return {
        wallClockSeconds: elapsedSeconds,
        cpuCoreSeconds,
        peakMemoryMb: peakMemoryMb > 0 ? peakMemoryMb : profile.memoryMb,
        gpuSeconds: profile.gpus ? elapsedSeconds * profile.gpus : 0,
        costCredits,
        nativeJobId: safeId,
        exitCode: (typeof job.exit_code === "object" ? job.exit_code?.return_code : job.exit_code) ?? 0,
      };
    } catch (err) {
      logger.warn(`[SlurmRestDriver] Failed to fetch metrics for job ${nativeJobId}`, { error: err });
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
    const safeId = path.basename(this.assertSafeNativeJobId(nativeJobId));
    const resolvedDir = path.resolve(workingDir);
    const resolvedLog = path.resolve(resolvedDir, `slurm-${safeId}.out`);
    const rootWithSep = resolvedDir.endsWith(path.sep) ? resolvedDir : resolvedDir + path.sep;
    if (!resolvedLog.startsWith(rootWithSep)) {
      throw new Error(`Unsafe log path detected for Slurm job ${nativeJobId}`);
    }
    return resolvedLog;
  }

  public async healthCheck(): Promise<{ ok: boolean; details?: string | undefined }> {
    const res = await this.ping();
    return {
      ok: res.ok,
      details: res.ok ? `slurmrestd ${res.version ?? this.apiVersion} (${res.latencyMs}ms)` : "slurmrestd unreachable",
    };
  }

  // ── Cluster Introspection & Diagnostics ──────────────────────────────

  public async ping(): Promise<{ ok: boolean; latencyMs: number; version?: string | undefined }> {
    const start = performance.now();
    try {
      const res = await this.request<{ meta?: { slurm?: { version?: string | undefined } | undefined } | undefined }>(
        "/ping",
        "GET",
      );
      const latencyMs = Math.round((performance.now() - start) * 10) / 10;
      return {
        ok: true,
        latencyMs,
        version: res.data?.meta?.slurm?.version || this.apiVersion,
      };
    } catch {
      return {
        ok: false,
        latencyMs: Math.round((performance.now() - start) * 10) / 10,
      };
    }
  }

  public async getPartitions(): Promise<SlurmPartitionInfo[]> {
    try {
      const res = await this.request<{ partitions?: SlurmRawPartition[] | undefined }>("/partitions", "GET");
      const partitions = res.data.partitions || [];
      return partitions.map((p) => ({
        name: p.name,
        state: (p.partition?.state || p.state || "UP").toUpperCase(),
        totalNodes: p.nodes?.total || p.total_nodes || 0,
        totalCpus: p.cpus?.total || p.total_cpus || 0,
        maxTimeMinutes: p.maximum_time?.minutes || p.max_time || 0,
        defaultMemoryMb: p.memory?.default || p.default_memory_mb,
      }));
    } catch {
      return [];
    }
  }

  public async getNodes(): Promise<SlurmNodeInfo[]> {
    try {
      const res = await this.request<{ nodes?: SlurmRawNode[] | undefined }>("/nodes", "GET");
      const nodes = res.data.nodes || [];
      return nodes.map((n) => {
        const rawState = Array.isArray(n.state) ? n.state[0] : n.state;
        return {
          name: n.name,
          state: (rawState || "UNKNOWN").toUpperCase(),
          cpus: n.cpus || 0,
          realMemoryMb: n.real_memory || 0,
          partitions: n.partitions || [],
        };
      });
    } catch {
      return [];
    }
  }
}
