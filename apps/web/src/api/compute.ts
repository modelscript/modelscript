// SPDX-License-Identifier: AGPL-3.0-or-later

import axios from "axios";
import { api } from "./client";
import { type TypedApiOptions, typedApiRequest } from "./typed-client";

export interface ComputeProfileInfo {
  id: string;
  name: string;
  description: string;
  cpus: number;
  memoryMb: number;
  gpus: number;
  gpuType?: string | undefined;
  partition: string;
  costCreditsPerHour: number;
  maxWalltimeSeconds?: number | undefined;
}

export const getComputeProfiles = async (): Promise<ComputeProfileInfo[]> => {
  try {
    const data = await typedApiRequest("get", "/api/v1/cae/profiles");
    return data.profiles.map((p) => ({
      ...p,
      gpus: p.gpus ?? 0,
    }));
  } catch {
    return [
      {
        id: "standard",
        name: "Standard Compute",
        description: "General ODE, 2D FEA and fast simulation runs",
        cpus: 4,
        memoryMb: 16384,
        gpus: 0,
        partition: "compute",
        costCreditsPerHour: 10,
      },
      {
        id: "high-memory",
        name: "High Memory",
        description: "Large 3D FEA solid models and dense matrices",
        cpus: 16,
        memoryMb: 262144,
        gpus: 0,
        partition: "highmem",
        costCreditsPerHour: 35,
      },
      {
        id: "gpu-a100",
        name: "GPU-Accelerated (NVIDIA A100)",
        description: "Machine learning surrogates, neural operators, GPU CFD",
        cpus: 8,
        memoryMb: 65536,
        gpus: 1,
        gpuType: "a100",
        partition: "gpu",
        costCreditsPerHour: 80,
      },
      {
        id: "hpc-mpi-64",
        name: "Multi-Node MPI Cluster (64 Cores)",
        description: "High-resolution turbulent CFD and multi-domain models",
        cpus: 64,
        memoryMb: 131072,
        gpus: 0,
        partition: "mpi",
        costCreditsPerHour: 150,
      },
    ];
  }
};

export interface HpcJobSummary {
  id: number;
  name: string;
  status: string;
  solver: string;
  computeProfile: string;
  cpuSeconds: number;
  gpuSeconds: number;
  costCredits: number;
  startedAt: string;
  completedAt: string | null;
  hasVtu: boolean;
  hasScalars: boolean;
  scalars?: Record<string, unknown> | undefined;
  resultDir?: string | undefined;
}

export interface ArtifactViewFromJobResult {
  id: number;
  artifactId: number;
  suggestedCaption: string;
  viewConfig: Record<string, unknown>;
}

export const getUserHpcJobs = async (limit = 20): Promise<HpcJobSummary[]> => {
  const data = await typedApiRequest("get", "/api/v1/cae/user-jobs", {
    query: { limit },
  });
  return data.jobs || [];
};

export const createArtifactViewFromHpcJob = async (
  jobId: number,
  options?: { colormap?: string | undefined; activeField?: string | undefined; title?: string | undefined },
): Promise<ArtifactViewFromJobResult> => {
  return typedApiRequest("post", "/api/v1/social/artifact-views/from-hpc-job", {
    body: {
      jobId,
      ...options,
    },
  });
};

// ── Cloud Simulation API ──────────────────────────────────────────

interface CloudSimulationRequest {
  modelName: string;
  modelSource?: string | undefined;
  libraryName?: string | undefined;
  libraryVersion?: string | undefined;
  dependencies?: { name: string; version: string }[] | undefined;
  profile?: string | undefined;
  startTime?: number | undefined;
  stopTime?: number | undefined;
  numberOfIntervals?: number | undefined;
  tolerance?: number | undefined;
  solver?: string | undefined;
  parameterOverrides?: Record<string, number> | undefined;
}

export interface CloudSimulationStatus {
  id: string;
  status: "pending" | "processing" | "queued" | "running" | "completed" | "success" | "failed" | "cancelled" | string;
  profile?: string | undefined;
  usage?:
    | {
        cpuSeconds?: number | undefined;
        gpuSeconds?: number | undefined;
        costCredits?: number | undefined;
        exitCode?: number | undefined;
      }
    | undefined;
  error?: string | undefined;
  logs?: string[] | undefined;
}

async function fetchHpcJobStatus(jobId: string | number): Promise<CloudSimulationStatus> {
  const data = await typedApiRequest("get", "/api/v1/hpc/jobs/{id}", {
    params: { id: String(jobId) },
  });
  const maybeLogs = (data as { logs?: unknown })?.logs;
  return {
    id: String(data?.jobId ?? (data as { id?: string | number })?.id ?? jobId),
    status: String(data?.status ?? "queued"),
    profile: data?.profile,
    usage: data?.usage
      ? {
          cpuSeconds: (data.usage as { cpuSeconds?: number }).cpuSeconds ?? data.usage.cpuCoreSeconds,
          gpuSeconds: data.usage.gpuSeconds,
          costCredits: data.usage.costCredits,
          exitCode: data.usage.exitCode,
        }
      : undefined,
    error: data?.error,
    logs: Array.isArray(maybeLogs) ? (maybeLogs as string[]) : undefined,
  };
}

async function fetchHpcJobResultText(jobId: string | number): Promise<string> {
  const { data } = await api.get<string>(`/hpc/jobs/${encodeURIComponent(String(jobId))}/result`, {
    responseType: "text",
  });
  return data;
}

export const submitCloudSimulation = async (req: CloudSimulationRequest): Promise<{ jobId: string }> => {
  const hasExperiment =
    req.startTime !== undefined ||
    req.stopTime !== undefined ||
    req.numberOfIntervals !== undefined ||
    req.tolerance !== undefined;
  const body: TypedApiOptions<"/api/v1/hpc/jobs", "post">["body"] = {
    domain: "modelica",
    name: req.modelName,
    modelName: req.modelName,
    ...(req.profile !== undefined ? { profile: req.profile } : {}),
    ...(req.modelSource !== undefined ? { sourceContent: req.modelSource } : {}),
    ...(req.libraryName !== undefined ? { libraryName: req.libraryName } : {}),
    ...(req.libraryVersion !== undefined ? { libraryVersion: req.libraryVersion } : {}),
    ...(req.dependencies !== undefined ? { dependencies: req.dependencies } : {}),
    ...(hasExperiment
      ? {
          experiment: {
            ...(req.startTime !== undefined ? { startTime: req.startTime } : {}),
            ...(req.stopTime !== undefined ? { stopTime: req.stopTime } : {}),
            ...(req.numberOfIntervals !== undefined ? { numberOfIntervals: req.numberOfIntervals } : {}),
            ...(req.tolerance !== undefined ? { tolerance: req.tolerance } : {}),
          },
        }
      : {}),
    ...(req.parameterOverrides !== undefined ? { parameters: req.parameterOverrides } : {}),
    ...(req.solver !== undefined ? { config: { solver: req.solver } } : {}),
  };
  const data = await typedApiRequest("post", "/api/v1/hpc/jobs", { body });
  return { jobId: data.jobId };
};

export const getCloudSimulationStatus = async (jobId: string): Promise<CloudSimulationStatus> => {
  return fetchHpcJobStatus(jobId);
};

export const getCloudSimulationResultCsv = async (jobId: string): Promise<string> => {
  return fetchHpcJobResultText(jobId);
};

// ── Cluster Health & Live HPC Queues ───────────────────────────────

interface ClusterPartitionInfo {
  name: string;
  label?: string | undefined;
  state: string;
  nodesTotal?: number | undefined;
  nodesIdle?: number | undefined;
  cpusPerNode?: number | undefined;
  memoryGb?: number | undefined;
  gpus?: string | number | undefined;
  maxTime?: string | undefined;
  costCreditsPerMin?: number | undefined;
  solvers?: string[] | undefined;
}

interface ClusterNodeInfo {
  name: string;
  partition?: string | undefined;
  state: string;
  cpus?: number | undefined;
  cpusAlloc?: number | undefined;
  cpusTotal?: number | undefined;
  memoryGb?: number | undefined;
  memoryUsedGb?: number | undefined;
  memoryTotalGb?: number | undefined;
  load?: number | undefined;
  loadAvg?: number | string | undefined;
}

export interface ClusterStatus {
  backend: "slurm-rest" | "slurm" | "local-process" | string;
  connected: boolean;
  latencyMs: number;
  version?: string | undefined;
  stagingBackend?: string | undefined;
  partitions: ClusterPartitionInfo[];
  nodesCount: number;
  nodes?: ClusterNodeInfo[] | undefined;
  maxTime?: string | undefined;
  gpus?: string | number | undefined;
  vramPerNode?: string | undefined;
}

export const getClusterStatus = async (): Promise<ClusterStatus> => {
  try {
    const data = await typedApiRequest("get", "/api/v1/cae/cluster/status");
    return {
      ...data,
      partitions: data.partitions as unknown as ClusterPartitionInfo[],
      nodes: data.nodes as unknown as ClusterNodeInfo[],
    };
  } catch {
    return {
      backend: "offline",
      connected: false,
      latencyMs: 0,
      version: "unavailable",
      partitions: [],
      nodesCount: 0,
      nodes: [],
    };
  }
};

export interface UnifiedJob {
  id: string | number;
  dbJobId?: number | null | undefined;
  name: string;
  domain: string;
  profile: string;
  status: "queued" | "running" | "completed" | "failed" | "cancelled" | "SUCCESS" | "FAILED" | string;
  progress?: number | undefined;
  costCredits?: number | undefined;
  elapsedSeconds?: number | undefined;
  startedAt?: string | number | undefined;
  hasVtu?: boolean | undefined;
  hasCsv?: boolean | undefined;
  studyKind?: string | undefined;
  standardFormat?: StudyStandardFormat | undefined;
  templateSlug?: string | undefined;
  modelName?: string | undefined;
  targetArtifact?: string | undefined;
  packageName?: string | undefined;
  packageVersion?: string | undefined;
  executionTarget?: string | undefined;
  sampleCount?: number | undefined;
  kpis?:
    | { id: string; label: string; value: number | string; unit?: string | undefined; status?: string | undefined }[]
    | undefined;
}

export interface ComputeJobStep {
  id: number;
  name: string;
  status: string;
  started_at?: string | undefined;
  completed_at?: string | null | undefined;
}

export interface ComputeJob {
  id: string | number;
  jobId?: string | undefined;
  name: string;
  status: string;
  type?: string | undefined;
  domain?: string | undefined;
  solver?: string | undefined;
  profile?: string | undefined;
  started_at?: string | undefined;
  startedAt?: string | number | undefined;
  completed_at?: string | null | undefined;
  completedAt?: string | number | null | undefined;
  elapsedSeconds?: number | undefined;
  costCredits?: number | undefined;
  usage?: Record<string, unknown> | undefined;
  error?: string | undefined;
  hasResult?: boolean | undefined;
  resultPath?: string | undefined;
  metadata?: string | Record<string, unknown> | undefined;
  studyResults?: unknown | undefined;
  steps?: ComputeJobStep[] | undefined;
  job?: ComputeJob | undefined;
}

interface RawComputeJobPayload {
  id?: string | number | undefined;
  jobId?: string | number | undefined;
  name?: string | undefined;
  status?: string | undefined;
  type?: string | undefined;
  domain?: string | undefined;
  solver?: string | undefined;
  profile?: string | null | undefined;
  compute_profile?: string | undefined;
  computeProfile?: string | undefined;
  started_at?: string | undefined;
  createdAt?: string | undefined;
  startTime?: number | undefined;
  startedAt?: string | number | undefined;
  completed_at?: string | null | undefined;
  completedAt?: string | number | null | undefined;
  endTime?: number | undefined;
  elapsedSeconds?: number | undefined;
  cpu_seconds?: number | undefined;
  costCredits?: number | undefined;
  cost_credits?: number | undefined;
  usage?: (Record<string, unknown> & { costCredits?: number | null | undefined }) | undefined;
  error?: string | undefined;
  hasResult?: boolean | undefined;
  resultPath?: string | undefined;
  metadata?: string | Record<string, unknown> | undefined;
  studyResults?: { solver?: string | undefined; [key: string]: unknown } | undefined;
  steps?: ComputeJobStep[] | undefined;
  job?: RawComputeJobPayload | undefined;
}

function mapToComputeJob(data: RawComputeJobPayload | null | undefined, fallbackId: string | number): ComputeJob {
  const raw: RawComputeJobPayload = data?.job && typeof data.job === "object" ? data.job : data || {};
  const steps: ComputeJobStep[] = Array.isArray(data?.steps) ? data.steps : Array.isArray(raw?.steps) ? raw.steps : [];

  let parsedMeta: Record<string, unknown> = {};
  try {
    if (typeof raw.metadata === "string") {
      parsedMeta = JSON.parse(raw.metadata) as Record<string, unknown>;
    } else if (raw.metadata && typeof raw.metadata === "object") {
      parsedMeta = raw.metadata;
    }
  } catch {}

  const studyResults = (data?.studyResults || raw?.studyResults || parsedMeta?.studyResults) as
    { solver?: string | undefined; [key: string]: unknown } | undefined;
  const resolvedId = raw.id ?? raw.jobId ?? fallbackId;
  const startedIso =
    raw.started_at ??
    raw.createdAt ??
    (typeof raw.startTime === "number"
      ? new Date(raw.startTime).toISOString()
      : typeof raw.startedAt === "string"
        ? raw.startedAt
        : undefined);
  const completedIso =
    raw.completed_at ??
    (typeof raw.completedAt === "string" ? raw.completedAt : undefined) ??
    (typeof raw.endTime === "number" ? new Date(raw.endTime).toISOString() : null);

  const baseJob: ComputeJob = {
    id: resolvedId,
    jobId: String(raw.jobId ?? resolvedId),
    name: raw.name || `Job #${String(resolvedId)}`,
    status: String(raw.status || "queued"),
    type:
      raw.type ||
      (raw.domain ? String(raw.domain).toUpperCase() : raw.solver ? String(raw.solver).toUpperCase() : "SIMULATION"),
    domain:
      raw.domain ||
      (typeof parsedMeta?.modelDomain === "string" ? parsedMeta.modelDomain : undefined) ||
      (raw.solver === "su2" ? "cfd" : raw.solver === "calculix" ? "fea" : "simulation"),
    solver:
      raw.solver ||
      (typeof parsedMeta?.solver === "string" ? parsedMeta.solver : undefined) ||
      (typeof studyResults?.solver === "string" ? studyResults.solver : undefined),
    profile:
      raw.profile ||
      raw.compute_profile ||
      raw.computeProfile ||
      (typeof parsedMeta?.computeProfile === "string" ? parsedMeta.computeProfile : undefined) ||
      "standard",
    started_at: startedIso,
    startedAt: raw.startedAt ?? raw.startTime ?? startedIso,
    completed_at: completedIso,
    completedAt: raw.completedAt ?? raw.endTime ?? completedIso,
    elapsedSeconds: raw.elapsedSeconds ?? raw.cpu_seconds,
    costCredits: raw.costCredits ?? raw.cost_credits ?? raw.usage?.costCredits ?? undefined,
    usage: raw.usage,
    error: raw.error,
    hasResult: raw.hasResult ?? Boolean(raw.resultPath || studyResults),
    resultPath: raw.resultPath,
    metadata: raw.metadata,
    studyResults,
    steps,
  };

  return {
    ...baseJob,
    job: baseJob,
    steps,
  };
}

export const getUnifiedUserJobs = async (limit = 50): Promise<UnifiedJob[]> => {
  const jobs: UnifiedJob[] = [];
  const seenDbIds = new Set<string>();

  try {
    const cloudRes = await typedApiRequest("get", "/api/v1/hpc/jobs", {
      query: { limit: String(limit) },
    });
    if (cloudRes?.jobs && Array.isArray(cloudRes.jobs)) {
      for (const j of cloudRes.jobs) {
        // Use canonical dbJobId when available so we never duplicate SQLite jobs
        const rawJobId = j.jobId ?? (j as { id?: string | number }).id ?? "";
        const canonicalId = j.dbJobId ? String(j.dbJobId) : `cloud-${String(rawJobId)}`;
        if (seenDbIds.has(canonicalId)) continue;
        seenDbIds.add(canonicalId);

        jobs.push({
          id: j.dbJobId ?? canonicalId,
          dbJobId: j.dbJobId ?? null,
          name: j.name || `Job #${canonicalId.slice(0, 8)}`,
          domain: j.domain || "modelica",
          profile: j.profile || "standard",
          status: j.status,
          costCredits: j.costCredits,
          startedAt: j.startTime,
        });
      }
    }
  } catch {
    // Ignore error fetching jobs
  }

  try {
    const caeRes = await typedApiRequest("get", "/api/v1/cae/user-jobs", { query: { limit: String(limit) } });
    if (caeRes?.jobs && Array.isArray(caeRes.jobs)) {
      for (const j of caeRes.jobs) {
        const canonicalId = String(j.id ?? "");
        if (seenDbIds.has(canonicalId)) continue;
        seenDbIds.add(canonicalId);

        const caeStatus = String(j.status || "").toUpperCase();
        const mappedStatus: UnifiedJob["status"] =
          caeStatus === "SUCCESS" || caeStatus === "COMPLETED"
            ? "completed"
            : caeStatus === "FAILED" || caeStatus === "ERROR"
              ? "failed"
              : caeStatus === "CANCELLED" || caeStatus === "CANCELED"
                ? "cancelled"
                : caeStatus === "PENDING" || caeStatus === "QUEUED"
                  ? "queued"
                  : "running";

        jobs.push({
          id: j.id,
          dbJobId: typeof j.id === "number" ? j.id : Number(j.id) || null,
          name: j.name,
          domain: j.solver === "su2" ? "cfd" : j.solver === "calculix" ? "fea" : "simulation",
          profile: j.computeProfile || "standard",
          status: mappedStatus,
          costCredits: j.costCredits,
          startedAt: j.startedAt,
          hasVtu: j.hasVtu,
          hasCsv: j.hasScalars,
        });
      }
    }
  } catch {
    // Ignore error fetching cae jobs
  }

  return jobs;
};

// ── Background Jobs & Engineering Study Templates API ───────────────

export const getDbJobs = async (): Promise<{ jobs: ComputeJob[] }> => {
  const data = await typedApiRequest("get", "/api/v1/jobs");
  return data as unknown as { jobs: ComputeJob[] };
};

export type StudyStandardFormat = "sedml" | "ssp-ssv" | "dakota";

export interface StudyInstanceArtifactPayload {
  standardFormat: StudyStandardFormat;
  filename: string;
  fileName?: string | undefined;
  fileExtension?: ".sedml" | ".ssv" | ".dakota" | undefined;
  mimeType: string;
  sourceContent: string;
  templateSlug: string;
  templateVersion?: string | undefined;
  modelId: string;
  modelName: string;
  modelDomain: string;
  packageName?: string | undefined;
  packageVersion?: string | undefined;
  executionTarget: string;
  computeProfile?: string | undefined;
  inputs: Record<string, number | string | boolean>;
  parameterBindings: { parameterName: string; nominalValue: number; min?: number; max?: number; unit?: string }[];
  observables: string[];
  createdAt: string;
}

interface StudyGalleryFilters {
  q?: string | undefined;
  sourceType?: string | undefined;
  standardFormat?: string | undefined;
  kind?: string | undefined;
  category?: string | undefined;
  domain?: string | undefined;
  target?: string | undefined;
}

export interface StudyPresetPayload {
  id: string;
  label: string;
  description: string;
  targetHint?: string | undefined;
  target?: string | undefined;
  profile?: "standard" | "high-cpu" | "gpu-a100" | undefined;
  values: Record<string, number | string | boolean>;
}

export interface StudyInputFieldPayload {
  key: string;
  label: string;
  type: "number" | "integer" | "select" | "boolean" | "text" | string;
  unit?: string | undefined;
  defaultValue: number | string | boolean;
  min?: number | undefined;
  max?: number | undefined;
  step?: number | undefined;
  options?: { value: string; label: string }[] | undefined;
  description?: string | undefined;
  group?: string | undefined;
}

export interface StudyDefinitionPayload {
  schemaVersion?: string | undefined;
  standardFormat?: StudyStandardFormat | undefined;
  id?: string | undefined;
  slug: string;
  name: string;
  version?: string | undefined;
  kind?: string | undefined;
  archetype?: string | undefined;
  category?: string | undefined;
  sourceType?: "official" | "package" | "community" | string | undefined;
  packageName?: string | null | undefined;
  packageVersion?: string | null | undefined;
  artifactPath?: string | null | undefined;
  targetModel?: string | null | undefined;
  targetArtifact?: string | null | undefined;
  bundledInRelease?: boolean | undefined;
  authorUsername?: string | undefined;
  standardAlignment?: string | undefined;
  solver?: string | undefined;
  estimatedDuration?: string | undefined;
  icon?: string | undefined;
  description?: string | undefined;
  tags?: string[] | undefined;
  featured?: boolean | undefined;
  starsCount?: number | undefined;
  runsCount?: number | undefined;
  modelContract?:
    | {
        domains?: string[] | undefined;
        dialects?: string[] | undefined;
        parameterSlots?: { slotId: string; label: string; description?: string; unit?: string }[] | undefined;
        observableSlots?: { slotId: string; label: string; description?: string; unit?: string }[] | undefined;
      }
    | undefined;
  inputs?: StudyInputFieldPayload[] | undefined;
  presets?: StudyPresetPayload[] | undefined;
  execution?:
    | {
        supportedTargets?: string[] | undefined;
        defaultTarget?: string | undefined;
        recommendedSolver?: string | undefined;
        recommendedProfile?: "wasm-edge" | "standard" | "high-cpu" | "gpu-a100" | string | undefined;
        estimatedCredits?: number | undefined;
        pipelineSteps?: string[] | undefined;
      }
    | undefined;
  steps?:
    (string | { id?: string; name?: string; title?: string; description?: string; command?: string })[] | undefined;
}

export interface CompatibleModelItem {
  id: string;
  name?: string | undefined;
  title?: string | undefined;
  qualifiedName?: string | undefined;
  modelName?: string | undefined;
  domain?: string | undefined;
  dialect?: string | undefined;
  source?: string | undefined;
  sourceType?: string | undefined;
  packageName?: string | undefined;
  packageVersion?: string | undefined;
  description?: string | undefined;
  summary?: string | undefined;
  parameters: {
    name: string;
    type?: string | undefined;
    defaultValue?: number | string | boolean | undefined;
    value?: number | undefined;
    unit?: string | undefined;
    min?: number | undefined;
    max?: number | undefined;
    description?: string | undefined;
  }[];
  observables: {
    name: string;
    type?: string | undefined;
    unit?: string | undefined;
    description?: string | undefined;
  }[];
  code?: string | undefined;
}

export interface StudyEnsembleBand {
  observable?: string | undefined;
  variable?: string | undefined;
  unit?: string | undefined;
  time?: number[] | undefined;
  t?: number[] | undefined;
  mean: number[];
  p05: number[];
  p50: number[];
  p95: number[];
  min?: number[] | undefined;
  max?: number[] | undefined;
}

export interface StudyTimeSeries {
  time?: number[] | undefined;
  t?: number[] | undefined;
  series?: Record<string, number[]> | undefined;
  variables?: { name: string; unit?: string | undefined; values: number[] }[] | undefined;
}

export interface StudyRunResultsPayload {
  studyKind: string;
  standardFormat?: StudyStandardFormat | undefined;
  studyInstance?: StudyInstanceArtifactPayload | undefined;
  templateSlug: string;
  templateName: string;
  modelName: string;
  modelDomain?: string | undefined;
  packageName?: string | undefined;
  packageVersion?: string | undefined;
  executionTarget: string;
  computeProfile: string;
  solver: string;
  sampleCount: number;
  kpis: {
    id: string;
    label: string;
    value: number | string;
    unit?: string | undefined;
    status?: "pass" | "warn" | "fail" | "info" | string | undefined;
  }[];
  timeSeries?: StudyTimeSeries | undefined;
  ensembleBands?: StudyEnsembleBand[] | undefined;
  sobolIndices?: { parameter: string; firstOrder: number; totalOrder: number }[] | undefined;
  sweepPoints?:
    | {
        sampleIndex: number;
        parameters: Record<string, number>;
        metrics: Record<string, number>;
        status: string;
        feasible?: boolean | undefined;
        paretoOptimal?: boolean | undefined;
      }[]
    | undefined;
  complianceMatrix?:
    | {
        caseId?: string | undefined;
        clause?: string | undefined;
        standardRef?: string | undefined;
        description?: string | undefined;
        requirement?: string | undefined;
        measuredValue?: string | undefined;
        measured?: string | undefined;
        limitSpec?: string | undefined;
        passed?: boolean | undefined;
        status?: "PASS" | "WARN" | "FAIL" | string | undefined;
      }[]
    | undefined;
  provenance?:
    | {
        studySchemaVersion?: string | undefined;
        templateSlug?: string | undefined;
        templateVersion?: string | undefined;
        modelName?: string | undefined;
        packageName?: string | undefined;
        packageVersion?: string | undefined;
        sha256Lock?: string | undefined;
        sha256LockHash?: string | undefined;
        completedAt?: string | undefined;
        executionTarget?: string | undefined;
        computeProfile?: string | undefined;
      }
    | undefined;
}

type JobTemplateEntry = StudyDefinitionPayload & {
  dbId?: number | undefined;
  studyDefinition?: StudyDefinitionPayload | undefined;
};

export const getJobTemplates = async (
  filters?: StudyGalleryFilters,
): Promise<{
  templates: JobTemplateEntry[];
  studyDefinitions?: StudyDefinitionPayload[];
  facets?: {
    bySource: Record<string, number>;
    byStandard?: Record<string, number>;
    byKind: Record<string, number>;
    byCategory: Record<string, number>;
    byDomain: Record<string, number>;
    byTarget: Record<string, number>;
  };
}> => {
  const data = await typedApiRequest(
    "get",
    "/api/v1/jobs/templates",
    filters !== undefined ? { query: filters } : undefined,
  );
  const rawList: unknown[] = Array.isArray(data?.templates)
    ? data.templates
    : Array.isArray(data?.studyDefinitions)
      ? data.studyDefinitions
      : [];

  const normalizedTemplates: JobTemplateEntry[] = [];
  for (const item of rawList) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const wrapped =
      rec["studyDefinition"] && typeof rec["studyDefinition"] === "object"
        ? (rec["studyDefinition"] as StudyDefinitionPayload)
        : undefined;
    const base = wrapped ?? (rec as unknown as StudyDefinitionPayload);
    if (!base?.slug && !base?.name) continue;
    const rawId = rec["id"];
    const numericId =
      typeof rawId === "number" ? rawId : typeof rawId === "string" && /^\d+$/.test(rawId) ? Number(rawId) : undefined;
    normalizedTemplates.push({
      ...base,
      id: base.id ?? (rawId != null ? String(rawId) : undefined),
      dbId: numericId,
      studyDefinition: wrapped ?? base,
    });
  }

  return {
    ...(data && typeof data === "object" ? data : {}),
    templates: normalizedTemplates,
    studyDefinitions: Array.isArray(data?.studyDefinitions)
      ? (data.studyDefinitions as unknown as StudyDefinitionPayload[])
      : normalizedTemplates.map((t) => t.studyDefinition ?? t),
  };
};

export const createStudyTemplate = async (payload: {
  name: string;
  slug?: string;
  description: string;
  kind: string;
  category: string;
  standardFormat?: StudyStandardFormat;
  rawStandardContent?: string;
  filename?: string;
  packageName?: string;
  packageVersion?: string;
  tags?: string[];
  modelContract?: unknown;
  inputs?: unknown[];
  execution?: unknown;
  outputs?: unknown;
}): Promise<unknown> => {
  return typedApiRequest("post", "/api/v1/jobs/templates", {
    body: payload as TypedApiOptions<"/api/v1/jobs/templates", "post">["body"],
  });
};

export const synthesizeStudyInstance = async (payload: {
  templateIdOrSlug?: string | number | undefined;
  templateSlug?: string | number | undefined;
  standardFormat?: StudyStandardFormat | undefined;
  modelId?: string | undefined;
  modelName?: string | undefined;
  modelDomain?: string | undefined;
  dialect?: string | undefined;
  modelCode?: string | undefined;
  packageName?: string | null | undefined;
  packageVersion?: string | null | undefined;
  executionTarget?: string | undefined;
  computeProfile?: string | undefined;
  presetId?: string | undefined;
  inputs?: Record<string, number | string | boolean> | undefined;
  studyInputs?: Record<string, number | string | boolean> | undefined;
  parameterOverrides?: Record<string, number> | undefined;
  observables?: string[] | undefined;
  saveInstanceToPackage?: string | boolean | undefined;
}): Promise<{
  studyDefinition: StudyDefinitionPayload;
  model: CompatibleModelItem;
  studyInstance: StudyInstanceArtifactPayload;
}> => {
  const data = await typedApiRequest("post", "/api/v1/jobs/synthesize", {
    params: { id: "" },
    body: payload as TypedApiOptions<"/api/v1/jobs/synthesize", "post">["body"],
  });
  return data as unknown as {
    studyDefinition: StudyDefinitionPayload;
    model: CompatibleModelItem;
    studyInstance: StudyInstanceArtifactPayload;
  };
};

export const runStudyJob = async (payload: {
  templateSlug?: string | undefined;
  templateIdOrSlug?: string | number | undefined;
  name?: string | undefined;
  modelName?: string | undefined;
  modelDomain?: string | undefined;
  modelCode?: string | undefined;
  packageName?: string | null | undefined;
  packageVersion?: string | null | undefined;
  targetArtifact?: string | undefined;
  executionTarget?: string | undefined;
  computeProfile?: string | undefined;
  standardFormat?: StudyStandardFormat | undefined;
  inputs?: Record<string, unknown> | undefined;
  parameterOverrides?: Record<string, number> | undefined;
  saveInstanceToPackage?: string | boolean | undefined;
  [key: string]: unknown;
}): Promise<unknown> => {
  return typedApiRequest("post", "/api/v1/jobs/runs", {
    params: { id: "" },
    body: payload as TypedApiOptions<"/api/v1/jobs/runs", "post">["body"],
  });
};

export const rerunStudyJob = async (
  jobId: string | number,
  overrides?: {
    executionTarget?: string;
    computeProfile?: string;
    inputs?: Record<string, number | string | boolean>;
    studyInstanceSource?: string;
  },
): Promise<unknown> => {
  return typedApiRequest("post", "/api/v1/jobs/{id}/rerun", {
    params: { id: String(jobId) },
    body: overrides || {},
  });
};

export const saveJobAsStudyTemplate = async (
  jobId: string | number,
  payload?: {
    name?: string;
    slug?: string;
    description?: string;
    packageName?: string;
    packageVersion?: string;
    standardFormat?: StudyStandardFormat;
  },
): Promise<{
  id: number;
  slug: string;
  studyDefinition: StudyDefinitionPayload;
  template?: { id: number; slug: string; name: string } | undefined;
}> => {
  const data = await typedApiRequest("post", "/api/v1/jobs/{id}/save-as-template", {
    params: { id: String(jobId) },
    body: payload || {},
  });
  return data as unknown as {
    id: number;
    slug: string;
    studyDefinition: StudyDefinitionPayload;
    template?: { id: number; slug: string; name: string } | undefined;
  };
};

export interface LinkedStudyJobItemPayload {
  id: number;
  name: string;
  status: string;
  type: string;
  createdAt: string;
  completedAt?: string | null | undefined;
  templateSlug: string;
  studyKind: string;
  standardFormat: StudyStandardFormat;
  modelName: string;
  modelDomain: string;
  targetArtifact?: string | null | undefined;
  packageName?: string | null | undefined;
  packageVersion?: string | null | undefined;
  executionTarget: string;
  computeProfile: string;
  sampleCount: number;
  kpis: { id: string; label: string; value: number | string; unit?: string | undefined; status?: string | undefined }[];
  studyInstance?: StudyInstanceArtifactPayload | undefined;
}

export const getLinkedPackageStudies = async (params: {
  package?: string | undefined;
  version?: string | undefined;
  artifact?: string | undefined;
  model?: string | undefined;
  domain?: string | undefined;
}): Promise<{
  bundledStudies: (StudyDefinitionPayload & { dbId?: number | undefined })[];
  linkedTemplates: (StudyDefinitionPayload & { dbId?: number | undefined })[];
  compatibleTemplates: (StudyDefinitionPayload & { dbId?: number | undefined })[];
  linkedJobs: LinkedStudyJobItemPayload[];
}> => {
  const data = await typedApiRequest("get", "/api/v1/jobs/linked", { query: params });
  return data as unknown as {
    bundledStudies: (StudyDefinitionPayload & { dbId?: number | undefined })[];
    linkedTemplates: (StudyDefinitionPayload & { dbId?: number | undefined })[];
    compatibleTemplates: (StudyDefinitionPayload & { dbId?: number | undefined })[];
    linkedJobs: LinkedStudyJobItemPayload[];
  };
};

export const getJobStudyInstance = async (
  jobId: string | number,
): Promise<{ studyInstance: StudyInstanceArtifactPayload }> => {
  const data = await typedApiRequest("get", "/api/v1/jobs/{id}/study-instance", {
    params: { id: String(jobId) },
  });
  return data as unknown as { studyInstance: StudyInstanceArtifactPayload };
};

export const getCompatibleModels = async (params?: {
  templateSlug?: string;
  domain?: string;
  q?: string;
  limit?: number;
}): Promise<{ models: CompatibleModelItem[] }> => {
  const data = await typedApiRequest(
    "get",
    "/api/v1/jobs/compatible-models",
    params !== undefined ? { query: params } : undefined,
  );
  return data as unknown as { models: CompatibleModelItem[] };
};

export const inspectModelSource = async (
  code: string,
  modelNameHint?: string,
): Promise<{
  modelName: string;
  parameters: unknown[];
  observables: unknown[];
}> => {
  return typedApiRequest("post", "/api/v1/jobs/inspect-model", {
    body: { code, modelNameHint },
  });
};

export const getJob = async (id: string | number): Promise<ComputeJob> => {
  const strId = String(id);
  if (strId.startsWith("cloud-")) {
    const rawId = strId.slice("cloud-".length);
    try {
      const data = await typedApiRequest("get", "/api/v1/hpc/jobs/{id}", { params: { id: rawId } });
      return mapToComputeJob(data, rawId);
    } catch {
      const data = await typedApiRequest("get", "/api/v1/jobs/{id}", { params: { id: rawId } });
      return mapToComputeJob(data as unknown as RawComputeJobPayload, rawId);
    }
  }
  if (strId.startsWith("cae-")) {
    const rawId = strId.slice("cae-".length);
    try {
      const data = await typedApiRequest("get", "/api/v1/cae/jobs/{id}", { params: { id: rawId } });
      return mapToComputeJob(data, rawId);
    } catch {
      const data = await typedApiRequest("get", "/api/v1/jobs/{id}", { params: { id: rawId } });
      return mapToComputeJob(data as unknown as RawComputeJobPayload, rawId);
    }
  }
  const data = await typedApiRequest("get", "/api/v1/jobs/{id}", { params: { id: strId } });
  return mapToComputeJob(data as unknown as RawComputeJobPayload, strId);
};

export const getJobLogs = async (
  id: string | number,
): Promise<string | { logs?: string[] | string; [key: string]: unknown }> => {
  const strId = String(id);
  if (strId.startsWith("cloud-")) {
    const rawId = strId.slice("cloud-".length);
    try {
      const data = await typedApiRequest("get", "/api/v1/hpc/jobs/{id}/logs", { params: { id: rawId } });
      return Array.isArray(data?.logs) ? data.logs.join("\n") : data;
    } catch {
      const data = await typedApiRequest("get", "/api/v1/jobs/{id}/logs", { params: { id: rawId } });
      return data as string | { logs?: string[] | string; [key: string]: unknown };
    }
  }
  if (strId.startsWith("cae-")) {
    const rawId = strId.slice("cae-".length);
    try {
      const data = await typedApiRequest("get", "/api/v1/cae/jobs/{id}/logs", { params: { id: rawId } });
      return Array.isArray(data?.logs)
        ? data.logs.join("\n")
        : (data as unknown as { logs?: string[] | string; [key: string]: unknown });
    } catch {
      const data = await typedApiRequest("get", "/api/v1/jobs/{id}/logs", { params: { id: rawId } });
      return data as string | { logs?: string[] | string; [key: string]: unknown };
    }
  }
  const data = await typedApiRequest("get", "/api/v1/jobs/{id}/logs", { params: { id: strId } });
  return data as string | { logs?: string[] | string; [key: string]: unknown };
};

export const cancelJob = async (
  id: string | number,
): Promise<{ success?: boolean; status?: string; message?: string; [key: string]: unknown }> => {
  const strId = String(id);
  if (strId.startsWith("cloud-")) {
    const rawId = strId.slice("cloud-".length);
    try {
      return await typedApiRequest("post", "/api/v1/hpc/jobs/{id}/cancel", { params: { id: rawId } });
    } catch {
      return await typedApiRequest("post", "/api/v1/jobs/{id}/cancel", { params: { id: rawId } });
    }
  }
  if (strId.startsWith("cae-")) {
    const rawId = strId.slice("cae-".length);
    try {
      return await typedApiRequest("post", "/api/v1/cae/jobs/{id}/cancel", { params: { id: rawId } });
    } catch {
      try {
        return await typedApiRequest("delete", "/api/v1/cae/jobs/{id}", { params: { id: rawId } });
      } catch {
        return await typedApiRequest("post", "/api/v1/jobs/{id}/cancel", { params: { id: rawId } });
      }
    }
  }
  return await typedApiRequest("post", "/api/v1/jobs/{id}/cancel", { params: { id: strId } });
};

export const retryJob = async (id: string | number): Promise<ComputeJob> => {
  const strId = String(id);
  if (strId.startsWith("cloud-")) {
    const rawId = strId.slice("cloud-".length);
    try {
      const data = await typedApiRequest("post", "/api/v1/hpc/jobs/{id}/retry", { params: { id: rawId } });
      return mapToComputeJob(data, rawId);
    } catch {
      const data = await typedApiRequest("post", "/api/v1/jobs/{id}/retry", { params: { id: rawId } });
      return mapToComputeJob(data as unknown as RawComputeJobPayload, rawId);
    }
  }
  if (strId.startsWith("cae-")) {
    const rawId = strId.slice("cae-".length);
    try {
      const data = await typedApiRequest("post", "/api/v1/cae/jobs/{id}/retry", { params: { id: rawId } });
      return mapToComputeJob(data, rawId);
    } catch {
      const data = await typedApiRequest("post", "/api/v1/jobs/{id}/retry", { params: { id: rawId } });
      return mapToComputeJob(data as unknown as RawComputeJobPayload, rawId);
    }
  }
  const data = await typedApiRequest("post", "/api/v1/jobs/{id}/retry", { params: { id: strId } });
  return mapToComputeJob(data as unknown as RawComputeJobPayload, strId);
};

interface JobTemplateRecord {
  id: number | string;
  slug?: string | undefined;
  name?: string | undefined;
  title?: string | undefined;
  description?: string | undefined;
  category?: string | undefined;
  config?: string | Record<string, unknown> | undefined;
  template?: Record<string, unknown> | undefined;
  [key: string]: unknown;
}

export interface CloudComputeProfile {
  id: string;
  name: string;
  description?: string | undefined;
  cpus?: number | undefined;
  memoryMb?: number | undefined;
  gpus?: number | undefined;
  gpuType?: string | null | undefined;
  partition?: string | undefined;
  costCreditsPerHour?: number | undefined;
  maxWalltimeSeconds?: number | undefined;
  // Optional backward-compatible legacy fields
  cpuCores?: number | undefined;
  memoryGb?: number | undefined;
  gpu?: string | null | undefined;
  creditsPerMinute?: number | undefined;
  costPerMinute?: number | undefined;
  [key: string]: unknown;
}

interface MqttParticipant {
  id?: string | undefined;
  clientId?: string | undefined;
  username?: string | undefined;
  topic?: string | undefined;
  connectedAt?: string | undefined;
  [key: string]: unknown;
}

export const getJobTemplate = async (id: string | number): Promise<JobTemplateRecord> => {
  const data = await typedApiRequest("get", "/api/v1/jobs/templates/{id}", {
    params: { id: String(id) },
  });
  return data as unknown as JobTemplateRecord;
};

export const runJobTemplate = async (
  id: string | number,
  payload?: Record<string, unknown>,
): Promise<{ jobId?: string | number; job?: ComputeJob; [key: string]: unknown }> => {
  const data = await typedApiRequest("post", "/api/v1/jobs/templates/{id}/run", {
    params: { id: String(id) },
    body: (payload || {}) as TypedApiOptions<"/api/v1/jobs/templates/{id}/run", "post">["body"],
  });
  return data as unknown as { jobId?: string | number; job?: ComputeJob; [key: string]: unknown };
};

// ── Dev & System API ────────────────────────────────────────────────
export const resetDevDb = async (): Promise<{ success?: boolean; message?: string; [key: string]: unknown }> => {
  const data = await typedApiRequest("post", "/api/v1/dev/reset");
  return data as { success?: boolean; message?: string; [key: string]: unknown };
};

// ── MQTT API ────────────────────────────────────────────────────────
export const getMqttParticipants = async (
  apiBaseUrl?: string,
): Promise<{ participants: MqttParticipant[]; connected: boolean }> => {
  if (apiBaseUrl) {
    const res = await axios.get(`${apiBaseUrl}/api/v1/mqtt/participants`, { timeout: 10000 });
    return res.data;
  }
  return typedApiRequest("get", "/api/v1/mqtt/participants");
};

// ── Cloud HPC & Simulation API ──────────────────────────────────────
export const dispatchCloudJob = async (payload: Record<string, unknown>): Promise<{ jobId: string }> => {
  const data = await typedApiRequest("post", "/api/v1/hpc/jobs", {
    body: payload as TypedApiOptions<"/api/v1/hpc/jobs", "post">["body"],
  });
  return { jobId: data.jobId };
};

export const getCloudJobStatus = async (jobId: string | number): Promise<CloudSimulationStatus> => {
  return fetchHpcJobStatus(jobId);
};

export const cancelCloudJob = async (
  jobId: string | number,
): Promise<{ success?: boolean; status?: string; message?: string; [key: string]: unknown }> => {
  return typedApiRequest("post", "/api/v1/hpc/jobs/{id}/cancel", {
    params: { id: String(jobId) },
  });
};

export const getCloudJobResult = async (jobId: string | number): Promise<string> => {
  return fetchHpcJobResultText(jobId);
};

export const getSimulationJobResult = async (jobId: string | number): Promise<string> => {
  return fetchHpcJobResultText(jobId);
};

// ── Physics & CAD API ───────────────────────────────────────────────
export const runPhysicsJob = async (payload: {
  geometryHash: string;
  config: Record<string, unknown>;
}): Promise<{ jobId: string }> => {
  const data = await typedApiRequest("post", "/api/v1/hpc/jobs", {
    body: {
      domain: "physics",
      name: String(
        payload.config?.["workflowClass"] || payload.config?.["type"] || `physics_${payload.geometryHash.slice(0, 8)}`,
      ),
      geometryHash: payload.geometryHash,
      config: payload.config,
    },
  });
  return { jobId: data.jobId };
};

export const convertCadGeometry = async (url: string): Promise<Record<string, unknown>> => {
  return typedApiRequest("get", "/api/v1/cad/convert", { query: { url } });
};
