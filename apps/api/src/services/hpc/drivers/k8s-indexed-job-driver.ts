// SPDX-License-Identifier: AGPL-3.0-or-later

import path from "node:path";
import { logger } from "../../../util/logger.js";
import { calculateCostCredits, getComputeProfile } from "../compute-profiles.js";
import type {
  ComputeProfile,
  HpcDriver,
  HpcJobSpec,
  HpcJobState,
  HpcResourceSpec,
  HpcSubmissionResult,
  HpcUsageMetrics,
} from "../hpc-types.js";
import { sanitizeUserEnv } from "../sbatch-generator.js";

export interface K8sIndexedJobDriverOptions {
  apiServerUrl?: string | undefined;
  namespace?: string | undefined;
  bearerToken?: string | undefined;
  workerImage?: string | undefined;
  offlineBundlePvc?: string | undefined;
  serviceAccountName?: string | undefined;
  fetchImpl?: typeof fetch | undefined;
  timeoutMs?: number | undefined;
}

export interface K8sEnvVar {
  name: string;
  value: string;
}

export interface K8sVolumeMount {
  name: string;
  mountPath: string;
  readOnly?: boolean | undefined;
}

export interface K8sVolume {
  name: string;
  persistentVolumeClaim?:
    | {
        claimName: string;
        readOnly?: boolean | undefined;
      }
    | undefined;
  emptyDir?:
    | {
        medium?: string | undefined;
        sizeLimit?: string | undefined;
      }
    | undefined;
}

export interface K8sIndexedJobManifest {
  apiVersion: "batch/v1";
  kind: "Job";
  metadata: {
    name: string;
    namespace: string;
    labels: Record<string, string>;
  };
  spec: {
    completionMode: "Indexed";
    completions: number;
    parallelism: number;
    backoffLimit: number;
    activeDeadlineSeconds: number;
    template: {
      metadata: {
        labels: Record<string, string>;
      };
      spec: {
        restartPolicy: "Never";
        serviceAccountName: string;
        automountServiceAccountToken: false;
        securityContext: {
          runAsNonRoot: true;
          runAsUser: 10001;
          runAsGroup: 10001;
          fsGroup: 10001;
          seccompProfile: {
            type: "RuntimeDefault";
          };
        };
        containers: Array<{
          name: string;
          image: string;
          imagePullPolicy: "IfNotPresent";
          command: string[];
          args: string[];
          env: K8sEnvVar[];
          resources: {
            requests: Record<string, string>;
            limits: Record<string, string>;
          };
          securityContext: {
            runAsNonRoot: true;
            runAsUser: 10001;
            allowPrivilegeEscalation: false;
            readOnlyRootFilesystem: true;
            capabilities: {
              drop: ["ALL"];
            };
          };
          volumeMounts: K8sVolumeMount[];
        }>;
        volumes: K8sVolume[];
      };
    };
  };
}

interface K8sJobCondition {
  type?: string | undefined;
  status?: string | undefined;
  reason?: string | undefined;
  message?: string | undefined;
}

interface K8sJobResource {
  metadata?:
    | {
        name?: string | undefined;
        namespace?: string | undefined;
        deletionTimestamp?: string | undefined;
      }
    | undefined;
  spec?:
    | {
        completions?: number | undefined;
        parallelism?: number | undefined;
      }
    | undefined;
  status?:
    | {
        active?: number | undefined;
        succeeded?: number | undefined;
        failed?: number | undefined;
        startTime?: string | undefined;
        completionTime?: string | undefined;
        conditions?: K8sJobCondition[] | undefined;
      }
    | undefined;
}

interface StoredJobMetadata {
  jobId: string;
  submittedAtMs: number;
  completions: number;
  allocatedResources: HpcResourceSpec;
}

const DEFAULT_API_SERVER_URL = "https://kubernetes.default.svc";
const DEFAULT_NAMESPACE = "modelscript-system";
const DEFAULT_WORKER_IMAGE = "ghcr.io/modelscript/hpc-worker:0.1.0";
const DEFAULT_OFFLINE_BUNDLE_PVC = "modelscript-offline-bundle-pvc";
const DEFAULT_SERVICE_ACCOUNT = "modelscript-hpc-worker";
const OFFLINE_BUNDLE_MOUNT_PATH = "/var/lib/modelscript/offline-bundle";

function sanitizeK8sName(raw: string): string {
  const normalized = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 63)
    .replace(/-+$/g, "");
  return normalized.length > 0 ? normalized : "msx-job";
}

function sanitizeK8sLabelValue(raw: string): string {
  const normalized = raw
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, "")
    .slice(0, 63)
    .replace(/[^a-zA-Z0-9]+$/g, "");
  return normalized.length > 0 ? normalized : "job";
}

function parseCompletionsFromArrayRange(arrayRange?: string): number {
  if (!arrayRange || typeof arrayRange !== "string") {
    return 1;
  }
  const trimmed = arrayRange.trim();
  const match = /^(\d+)(?:-(\d+))?(?::\d+)?$/.exec(trimmed);
  if (!match) {
    return 1;
  }
  const start = Number.parseInt(match[1] ?? "0", 10);
  if (match[2] !== undefined) {
    const end = Number.parseInt(match[2], 10);
    return Math.max(1, end - start + 1);
  }
  return 1;
}

/**
 * Builds a hardened Kubernetes `batch/v1` Indexed Job manifest for air-gapped HPC sweeps.
 */
export function buildK8sIndexedJobManifest(
  spec: HpcJobSpec,
  options: K8sIndexedJobDriverOptions = {},
): K8sIndexedJobManifest {
  const namespace = (options.namespace ?? DEFAULT_NAMESPACE).trim() || DEFAULT_NAMESPACE;
  const workerImage = (options.workerImage ?? DEFAULT_WORKER_IMAGE).trim() || DEFAULT_WORKER_IMAGE;
  const offlineBundlePvc =
    (options.offlineBundlePvc ?? DEFAULT_OFFLINE_BUNDLE_PVC).trim() || DEFAULT_OFFLINE_BUNDLE_PVC;
  const serviceAccountName = (options.serviceAccountName ?? DEFAULT_SERVICE_ACCOUNT).trim() || DEFAULT_SERVICE_ACCOUNT;

  const completions = parseCompletionsFromArrayRange(spec.resources.arrayRange);
  const rawParallelism =
    typeof spec.resources.arrayThrottle === "number" && Number.isFinite(spec.resources.arrayThrottle)
      ? Math.floor(spec.resources.arrayThrottle)
      : completions;
  const parallelism = Math.max(1, Math.min(completions, rawParallelism));

  const rawDeadline =
    spec.resources.maxWallClockSeconds ??
    (spec.resources.timeLimitMinutes !== undefined ? spec.resources.timeLimitMinutes * 60 : undefined) ??
    3600;
  const activeDeadlineSeconds =
    Number.isFinite(rawDeadline) && rawDeadline > 0 ? Math.max(1, Math.floor(rawDeadline)) : 3600;

  const safeUserEnv = sanitizeUserEnv(spec.env);
  const envMap: Record<string, string> = {
    ...safeUserEnv,
    AIRGAP_ENFORCED: "true",
    MSX_JOB_ID: spec.jobId,
    MSX_AIRGAP_OFFLINE_BUNDLE_DIR: OFFLINE_BUNDLE_MOUNT_PATH,
  };
  const env: K8sEnvVar[] = Object.entries(envMap).map(([name, value]) => ({ name, value }));

  const cpus = Math.max(1, Math.floor(spec.resources.cpusPerTask ?? 1));
  const memoryMb = Math.max(128, Math.floor(spec.resources.memoryMb ?? 2048));
  const requests: Record<string, string> = {
    cpu: String(cpus),
    memory: `${memoryMb}Mi`,
  };
  const limits: Record<string, string> = {
    cpu: String(cpus),
    memory: `${memoryMb}Mi`,
  };
  if (spec.resources.gpus && spec.resources.gpus > 0) {
    const gpuCount = String(Math.floor(spec.resources.gpus));
    requests["nvidia.com/gpu"] = gpuCount;
    limits["nvidia.com/gpu"] = gpuCount;
  }

  const labels: Record<string, string> = {
    "app.kubernetes.io/name": "modelscript-hpc-worker",
    "app.kubernetes.io/component": "compute-worker",
    "app.kubernetes.io/part-of": "modelscript-enterprise",
    "modelscript.org/job-id": sanitizeK8sLabelValue(spec.jobId),
  };

  return {
    apiVersion: "batch/v1",
    kind: "Job",
    metadata: {
      name: sanitizeK8sName(spec.jobId),
      namespace,
      labels,
    },
    spec: {
      completionMode: "Indexed",
      completions,
      parallelism,
      backoffLimit: 1,
      activeDeadlineSeconds,
      template: {
        metadata: {
          labels: { ...labels },
        },
        spec: {
          restartPolicy: "Never",
          serviceAccountName,
          automountServiceAccountToken: false,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 10001,
            runAsGroup: 10001,
            fsGroup: 10001,
            seccompProfile: {
              type: "RuntimeDefault",
            },
          },
          containers: [
            {
              name: "hpc-worker",
              image: workerImage,
              imagePullPolicy: "IfNotPresent",
              command: [spec.command],
              args: spec.args.map((arg) => String(arg)),
              env,
              resources: {
                requests,
                limits,
              },
              securityContext: {
                runAsNonRoot: true,
                runAsUser: 10001,
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: {
                  drop: ["ALL"],
                },
              },
              volumeMounts: [
                {
                  name: "offline-bundle",
                  mountPath: OFFLINE_BUNDLE_MOUNT_PATH,
                  readOnly: true,
                },
                {
                  name: "tmp",
                  mountPath: "/tmp",
                },
              ],
            },
          ],
          volumes: [
            {
              name: "offline-bundle",
              persistentVolumeClaim: {
                claimName: offlineBundlePvc,
                readOnly: true,
              },
            },
            {
              name: "tmp",
              emptyDir: {
                medium: "Memory",
                sizeLimit: "1Gi",
              },
            },
          ],
        },
      },
    },
  };
}

class K8sApiError extends Error {
  constructor(
    message: string,
    readonly statusCode: number,
  ) {
    super(message);
    this.name = "K8sApiError";
  }
}

/**
 * Kubernetes `batch/v1` Indexed Job HPC driver for air-gapped/on-prem sweeps.
 */
export class K8sIndexedJobDriver implements HpcDriver {
  readonly type = "k8s-indexed-job" as const;
  private readonly apiServerUrl: string;
  private readonly namespace: string;
  private readonly bearerToken?: string | undefined;
  private readonly workerImage: string;
  private readonly offlineBundlePvc: string;
  private readonly serviceAccountName: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;
  private readonly jobMetadata = new Map<string, StoredJobMetadata>();
  private readonly cancelledJobs = new Set<string>();

  constructor(options: K8sIndexedJobDriverOptions = {}) {
    const rawApiServerUrl = (
      options.apiServerUrl ??
      process.env["K8S_API_SERVER_URL"] ??
      DEFAULT_API_SERVER_URL
    ).trim();
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawApiServerUrl);
    } catch {
      throw new Error(`Invalid K8sIndexedJobDriver apiServerUrl: ${rawApiServerUrl}`);
    }
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(
        `K8sIndexedJobDriver apiServerUrl must use http:// or https:// protocol (got ${parsedUrl.protocol})`,
      );
    }
    this.bearerToken = options.bearerToken ?? process.env["K8S_BEARER_TOKEN"];
    if (process.env["NODE_ENV"] === "production" && this.bearerToken && parsedUrl.protocol !== "https:") {
      throw new Error("K8sIndexedJobDriver requires https:// apiServerUrl in production when sending bearer tokens.");
    }

    this.apiServerUrl = rawApiServerUrl.replace(/\/+$/, "");
    this.namespace =
      (options.namespace ?? process.env["K8S_NAMESPACE"] ?? DEFAULT_NAMESPACE).trim() || DEFAULT_NAMESPACE;
    this.workerImage =
      (options.workerImage ?? process.env["K8S_HPC_WORKER_IMAGE"] ?? DEFAULT_WORKER_IMAGE).trim() ||
      DEFAULT_WORKER_IMAGE;
    this.offlineBundlePvc =
      (options.offlineBundlePvc ?? process.env["K8S_OFFLINE_BUNDLE_PVC"] ?? DEFAULT_OFFLINE_BUNDLE_PVC).trim() ||
      DEFAULT_OFFLINE_BUNDLE_PVC;
    this.serviceAccountName =
      (options.serviceAccountName ?? process.env["K8S_HPC_SERVICE_ACCOUNT"] ?? DEFAULT_SERVICE_ACCOUNT).trim() ||
      DEFAULT_SERVICE_ACCOUNT;
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
  }

  private assertSafeNativeJobId(nativeJobId: string): string {
    const trimmed = String(nativeJobId).trim();
    if (!/^[a-zA-Z0-9_.-]{1,64}$/.test(trimmed) || trimmed.startsWith("-") || trimmed.includes("..")) {
      throw new Error(`Invalid K8sIndexedJob nativeJobId: ${nativeJobId}`);
    }
    return trimmed;
  }

  private getHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
    };
    if (this.bearerToken) {
      headers["Authorization"] = `Bearer ${this.bearerToken}`;
    }
    return headers;
  }

  private async request<T>(endpoint: string, method = "GET", body?: unknown): Promise<{ status: number; data: T }> {
    const url = `${this.apiServerUrl}${endpoint.startsWith("/") ? endpoint : `/${endpoint}`}`;
    const init: RequestInit = {
      method,
      headers: this.getHeaders(),
      signal: AbortSignal.timeout(this.timeoutMs),
    };
    if (body !== undefined) {
      init.body = JSON.stringify(body);
    }

    const res = await this.fetchImpl(url, init);
    const text = await res.text();
    let data: Record<string, unknown> = {};
    try {
      data = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    } catch {
      data = { rawText: text };
    }

    if (!res.ok) {
      const errMsg =
        (typeof data["message"] === "string" && data["message"]) ||
        (typeof data["error"] === "string" && data["error"]) ||
        `Kubernetes Job API error: HTTP ${res.status} (${method} ${endpoint})`;
      throw new K8sApiError(errMsg, res.status);
    }

    return { status: res.status, data: data as T };
  }

  public async submit(spec: HpcJobSpec): Promise<HpcSubmissionResult> {
    const manifest = buildK8sIndexedJobManifest(spec, {
      namespace: this.namespace,
      workerImage: this.workerImage,
      offlineBundlePvc: this.offlineBundlePvc,
      serviceAccountName: this.serviceAccountName,
    });

    const endpoint = `/apis/batch/v1/namespaces/${encodeURIComponent(this.namespace)}/jobs`;
    const res = await this.request<K8sJobResource>(endpoint, "POST", manifest);
    const nativeJobId = this.assertSafeNativeJobId(res.data.metadata?.name || manifest.metadata.name);

    this.cancelledJobs.delete(nativeJobId);
    this.jobMetadata.set(nativeJobId, {
      jobId: spec.jobId,
      submittedAtMs: Date.now(),
      completions: manifest.spec.completions,
      allocatedResources: spec.resources,
    });

    const profile = getComputeProfile(spec.profileId);

    return {
      nativeJobId,
      driverType: "k8s-indexed-job",
      allocatedResources: spec.resources,
      estimatedCreditsPerHour: profile.costCreditsPerHour,
    };
  }

  public async pollStatus(nativeJobId: string): Promise<{ state: HpcJobState; exitCode?: number | undefined }> {
    const safeId = this.assertSafeNativeJobId(nativeJobId);
    const endpoint = `/apis/batch/v1/namespaces/${encodeURIComponent(this.namespace)}/jobs/${encodeURIComponent(safeId)}`;

    let res: { status: number; data: K8sJobResource };
    try {
      res = await this.request<K8sJobResource>(endpoint, "GET");
    } catch (err) {
      if (err instanceof K8sApiError && err.statusCode === 404 && this.cancelledJobs.has(safeId)) {
        return { state: "CANCELLED", exitCode: 130 };
      }
      throw err;
    }

    const job = res.data;
    if (job.metadata?.deletionTimestamp || this.cancelledJobs.has(safeId)) {
      return { state: "CANCELLED", exitCode: 130 };
    }

    const status = job.status;
    const conditions = Array.isArray(status?.conditions) ? status.conditions : [];

    if (conditions.some((c) => c.type === "Complete" && c.status === "True")) {
      return { state: "COMPLETED", exitCode: 0 };
    }
    if (conditions.some((c) => c.type === "Failed" && c.status === "True")) {
      return { state: "FAILED", exitCode: 1 };
    }

    const active = status?.active ?? 0;
    const succeeded = status?.succeeded ?? 0;
    const failed = status?.failed ?? 0;
    const expectedCompletions = job.spec?.completions ?? this.jobMetadata.get(safeId)?.completions ?? 1;

    if (active > 0) {
      return { state: "RUNNING" };
    }
    if (succeeded >= expectedCompletions) {
      return { state: "COMPLETED", exitCode: 0 };
    }
    if (failed > 0) {
      return { state: "FAILED", exitCode: 1 };
    }

    return { state: "PENDING" };
  }

  public async cancel(nativeJobId: string): Promise<boolean> {
    try {
      const safeId = this.assertSafeNativeJobId(nativeJobId);
      const endpoint = `/apis/batch/v1/namespaces/${encodeURIComponent(this.namespace)}/jobs/${encodeURIComponent(safeId)}?propagationPolicy=Background`;
      await this.request(endpoint, "DELETE");
      this.cancelledJobs.add(safeId);
      return true;
    } catch (err) {
      logger.warn(`[K8sIndexedJobDriver] Failed to cancel job ${nativeJobId}`, { error: err });
      return false;
    }
  }

  public async getMetrics(nativeJobId: string, _workingDir: string, profile: ComputeProfile): Promise<HpcUsageMetrics> {
    const safeId = this.assertSafeNativeJobId(nativeJobId);
    const stored = this.jobMetadata.get(safeId);

    try {
      const endpoint = `/apis/batch/v1/namespaces/${encodeURIComponent(this.namespace)}/jobs/${encodeURIComponent(safeId)}`;
      const res = await this.request<K8sJobResource>(endpoint, "GET");
      const job = res.data;
      const status = job.status;
      const conditions = Array.isArray(status?.conditions) ? status.conditions : [];

      const startMs = status?.startTime ? Date.parse(status.startTime) : (stored?.submittedAtMs ?? 0);
      const endMs = status?.completionTime ? Date.parse(status.completionTime) : Date.now();
      const wallClockSeconds =
        Number.isFinite(startMs) && startMs > 0 && Number.isFinite(endMs) && endMs >= startMs
          ? Math.round((endMs - startMs) / 1000)
          : 0;

      const cpus = stored?.allocatedResources.cpusPerTask ?? profile.cpus ?? 1;
      const peakMemoryMb = stored?.allocatedResources.memoryMb ?? profile.memoryMb;
      const gpus = stored?.allocatedResources.gpus ?? profile.gpus ?? 0;
      const expectedCompletions = job.spec?.completions ?? stored?.completions ?? 1;

      const isComplete =
        conditions.some((c) => c.type === "Complete" && c.status === "True") ||
        ((status?.succeeded ?? 0) >= expectedCompletions && (status?.active ?? 0) === 0);
      const isFailed =
        conditions.some((c) => c.type === "Failed" && c.status === "True") ||
        ((status?.failed ?? 0) > 0 && (status?.active ?? 0) === 0);

      let exitCode: number | undefined;
      if (isComplete) {
        exitCode = 0;
      } else if (isFailed) {
        exitCode = 1;
      }

      return {
        wallClockSeconds,
        cpuCoreSeconds: wallClockSeconds * cpus,
        peakMemoryMb,
        gpuSeconds: gpus > 0 ? wallClockSeconds * gpus : 0,
        costCredits: calculateCostCredits(wallClockSeconds, profile),
        nativeJobId: safeId,
        exitCode,
      };
    } catch (err) {
      logger.warn(`[K8sIndexedJobDriver] Failed to fetch metrics for job ${nativeJobId}`, { error: err });
      return {
        wallClockSeconds: 0,
        cpuCoreSeconds: 0,
        peakMemoryMb: profile.memoryMb,
        costCredits: 0,
        nativeJobId: safeId,
        exitCode: -1,
      };
    }
  }

  public getLogPath(nativeJobId: string, workingDir: string): string {
    const safeId = path.basename(this.assertSafeNativeJobId(nativeJobId));
    const resolvedDir = path.resolve(workingDir);
    const resolvedLog = path.resolve(resolvedDir, `k8s-${safeId}.log`);
    const rootWithSep = resolvedDir.endsWith(path.sep) ? resolvedDir : resolvedDir + path.sep;
    if (!resolvedLog.startsWith(rootWithSep)) {
      throw new Error(`Unsafe log path detected for K8sIndexedJob ${nativeJobId}`);
    }
    return path.join(workingDir, `k8s-${safeId}.log`);
  }

  public async healthCheck(): Promise<{ ok: boolean; details?: string | undefined }> {
    try {
      await this.request<Record<string, unknown>>(
        `/apis/batch/v1/namespaces/${encodeURIComponent(this.namespace)}/jobs?limit=1`,
        "GET",
      );
      return {
        ok: true,
        details: `K8sIndexedJobDriver healthy (namespace=${this.namespace})`,
      };
    } catch (err) {
      return {
        ok: false,
        details: err instanceof Error ? err.message : "Kubernetes API unreachable",
      };
    }
  }
}
