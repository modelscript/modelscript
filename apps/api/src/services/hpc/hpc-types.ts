// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Core type definitions for ModelScript HPC (High-Performance Computing) orchestration.
 */

export type HpcJobState = "PENDING" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";

export interface HpcSandboxConfig {
  enabled?: boolean | undefined;
  runtime?: "auto" | "docker" | "podman" | "unshare" | "bwrap" | "none" | undefined;
  networkIsolation?: boolean | undefined;
  readOnlyRoot?: boolean | undefined;
  tmpfsSizeMb?: number | undefined;
  image?: string | undefined;
  seccompProfile?: string | undefined;
  dropCapabilities?: boolean | undefined;
  allowUnsandboxedFallback?: boolean | undefined;
}

export interface HpcResourceSpec {
  nodes?: number | undefined;
  tasksPerNode?: number | undefined;
  cpusPerTask?: number | undefined;
  gpus?: number | undefined;
  gpuType?: "a100" | "v100" | "t4" | "h100" | undefined;
  memoryMb?: number | undefined;
  timeLimitMinutes?: number | undefined;
  maxWallClockSeconds?: number | undefined;
  networkIsolation?: boolean | undefined;
  cpuMaxLimitPercent?: number | undefined;
  memoryMaxMb?: number | undefined;
  partition?: string | undefined;
  account?: string | undefined;
  qos?: string | undefined;
  arrayRange?: string | undefined;
  arrayThrottle?: number | undefined;
  shardSize?: number | undefined;
}

export interface ComputeProfile {
  id: string;
  name: string;
  description: string;
  partition: string;
  cpus: number;
  memoryMb: number;
  gpus?: number | undefined;
  gpuType?: "a100" | "v100" | "t4" | "h100" | undefined;
  tasksPerNode?: number | undefined;
  nodes?: number | undefined;
  costCreditsPerHour: number;
  maxWallClockMinutes?: number | undefined;
}

import type { JobStagingManifest } from "./staging/staging-types.js";

export interface HpcJobSpec {
  jobId: string;
  name: string;
  command: string;
  args: string[];
  workingDir: string;
  userId?: number | undefined;
  profileId?: string | undefined;
  resources: HpcResourceSpec;
  sandbox?: HpcSandboxConfig | undefined;
  env?: Record<string, string> | undefined;
  modules?: string[] | undefined;
  apptainerImage?: string | undefined;
  stagingManifest?: JobStagingManifest | undefined;
}

export interface HpcUsageMetrics {
  wallClockSeconds: number;
  cpuCoreSeconds: number;
  peakMemoryMb: number;
  gpuSeconds?: number | undefined;
  costCredits: number;
  nativeJobId?: string | undefined;
  exitCode?: number | undefined;
  suspiciousActivity?: "potential_cryptomining" | "timeout" | "credit_exhausted" | undefined;
  networkIsolationEnforced?: boolean | undefined;
  sandboxRuntime?: string | undefined;
}

export type HpcDriverType =
  "local" | "slurm" | "slurm-rest" | "pbs" | "kuberay" | "k8s-indexed-job" | "sidecar" | "mock";

export interface HpcSubmissionResult {
  nativeJobId: string;
  driverType: HpcDriverType;
  allocatedResources: HpcResourceSpec;
  estimatedCreditsPerHour: number;
}

export interface HpcDriver {
  readonly type: HpcDriverType;
  submit(spec: HpcJobSpec): Promise<HpcSubmissionResult>;
  pollStatus(nativeJobId: string): Promise<{ state: HpcJobState; exitCode?: number | undefined }>;
  cancel(nativeJobId: string): Promise<boolean>;
  getMetrics(nativeJobId: string, workingDir: string, profile: ComputeProfile): Promise<HpcUsageMetrics>;
  getLogPath(nativeJobId: string, workingDir: string): string;
  healthCheck?(): Promise<{ ok: boolean; details?: string | undefined }>;
  shutdown?(): Promise<void>;
}
