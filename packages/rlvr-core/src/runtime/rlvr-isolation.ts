// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Tiered RLVR Execution Isolation & Fail-Closed Capability Selector.
 *
 * Provides three progressively stronger execution isolation tiers for RLVR rollouts,
 * verification probes, and untrusted engineering workloads:
 *
 *   1. `worker_thread`    — In-process V8 worker thread pool (`RlvrWorkerPool`) with hard
 *                           wall-clock preemption and heap ceilings for trusted local JS/WASM.
 *   2. `wasi_fuel`        — Out-of-process `wasmtime run` with deterministic instruction fuel,
 *                           linear-memory ceilings, zero network, and capability-scoped
 *                           `/workspace` directory preopening for untrusted WASM workloads.
 *   3. `container_gvisor` — Rootless, hardened OCI container execution (`--network=none`,
 *                           `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`,
 *                           `--pids-limit`, `--memory`, `--cpus`, plus `--runtime=runsc` when
 *                           gVisor is available) for untrusted native/C99 SiL workloads.
 */

import { execFile, spawn } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import * as path from "node:path";
import { Worker } from "node:worker_threads";

import {
  RlvrWorkerPool,
  type RlvrWorkerPoolOptions,
  type RlvrWorkerResult,
  type RlvrWorkerTask,
} from "./rlvr-worker-pool.js";

export type RlvrIsolationTier = "worker_thread" | "wasi_fuel" | "container_gvisor";

export type RlvrWorkloadTrust = "trusted_local" | "untrusted_wasm" | "untrusted_native";

export interface RlvrIsolationPolicy {
  preferredTier?: RlvrIsolationTier | undefined;
  trust: RlvrWorkloadTrust;
  dialect?: string | undefined;
  requireNativeTooling?: boolean | undefined;
  failClosed?: boolean | undefined;
  fuelBudget?: number | undefined;
  memoryLimitMb?: number | undefined;
  timeoutMs?: number | undefined;
  allowNetwork?: false | undefined;
}

export interface RlvrIsolationCapabilities {
  workerThread: boolean;
  wasmtimeCli: boolean;
  wasmtimeVersion?: string | undefined;
  containerRuntime?: "runsc" | "podman" | "docker" | null | undefined;
  gvisorAvailable: boolean;
}

export interface RlvrIsolationCommandSpec {
  tier: RlvrIsolationTier;
  executable: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string | undefined;
  timeoutMs: number;
  fuelBudget?: number | undefined;
  memoryLimitMb: number;
  allowNetwork: false;
  preopenWorkspaceDir?: string | undefined;
}

export interface RlvrIsolationCommandRequest {
  /** Path to a WASM module (for `wasi_fuel`). */
  modulePath?: string | undefined;
  /** Capability-scoped host workspace directory mapped to `/workspace`. */
  workspaceDir?: string | undefined;
  /** Container OCI image reference (for `container_gvisor`). */
  image?: string | undefined;
  /** Command arguments passed to the WASM module or container entrypoint. */
  command?: string[] | undefined;
  /** Alias for `command` arguments. */
  args?: string[] | undefined;
  /** Optional deterministic fuel budget override. */
  fuelBudget?: number | undefined;
  /** Optional memory ceiling override in MiB. */
  memoryLimitMb?: number | undefined;
  /** Optional wall-clock timeout override in ms. */
  timeoutMs?: number | undefined;
  /** Explicit restricted environment variables (never inherits host `process.env`). */
  env?: Record<string, string> | undefined;
}

export interface RlvrCommandExecutionResult {
  ok: boolean;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  elapsedMs: number;
  spec: RlvrIsolationCommandSpec;
}

export interface RlvrIsolationDriver {
  readonly tier: RlvrIsolationTier;
  buildCommandSpec(request?: RlvrIsolationCommandRequest): RlvrIsolationCommandSpec;
  executeWasmCommand?(request: RlvrIsolationCommandRequest): Promise<RlvrCommandExecutionResult>;
  executeCommand?(request: RlvrIsolationCommandRequest): Promise<RlvrCommandExecutionResult>;
  executeInWorker?<TResult = unknown>(task: RlvrWorkerTask, timeoutMs?: number): Promise<RlvrWorkerResult<TResult>>;
  dispose?(): Promise<void>;
}

export interface ExecProbeOutcome {
  ok: boolean;
  stdout: string;
  stderr: string;
}

export type ExecProbeFn = (file: string, args: string[], timeoutMs: number) => Promise<ExecProbeOutcome>;

export interface ProbeIsolationOptions {
  timeoutMs?: number | undefined;
  execProbe?: ExecProbeFn | undefined;
}

export interface WorkerThreadIsolationDriverOptions {
  pool?: RlvrWorkerPool | undefined;
  poolOptions?: RlvrWorkerPoolOptions | undefined;
  defaultTimeoutMs?: number | undefined;
  maxMemoryMb?: number | undefined;
}

export interface WasiFuelIsolationDriverOptions {
  executable?: string | undefined;
  fuelBudget?: number | undefined;
  memoryLimitMb?: number | undefined;
  timeoutMs?: number | undefined;
  workspaceRoot?: string | undefined;
  failClosed?: boolean | undefined;
  wasmtimeAvailable?: boolean | undefined;
}

export interface ContainerIsolationDriverOptions {
  runtime?: "runsc" | "podman" | "docker" | null | undefined;
  gvisorAvailable?: boolean | undefined;
  defaultImage?: string | undefined;
  memoryLimitMb?: number | undefined;
  pidsLimit?: number | undefined;
  cpus?: number | undefined;
  timeoutMs?: number | undefined;
  workspaceRoot?: string | undefined;
  failClosed?: boolean | undefined;
  user?: string | undefined;
}

export const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
export const DEFAULT_WASI_FUEL_BUDGET = 1_000_000;
export const DEFAULT_ISOLATION_MEMORY_MB = 128;
export const DEFAULT_ISOLATION_TIMEOUT_MS = 5_000;
export const DEFAULT_CONTAINER_PIDS_LIMIT = 64;
export const DEFAULT_CONTAINER_CPUS = 1;
export const DEFAULT_CONTAINER_IMAGE = "modelscript/rlvr-sandbox:latest";
export const DEFAULT_CONTAINER_USER = "65534:65534";

/**
 * Thrown when a required RLVR isolation tier is unavailable and `failClosed` prohibits
 * falling back to a weaker isolation boundary.
 */
export class RlvrIsolationUnavailableError extends Error {
  public readonly tier: RlvrIsolationTier;
  public readonly trust: RlvrWorkloadTrust;
  public readonly reason: string;

  constructor(tier: RlvrIsolationTier, trust: RlvrWorkloadTrust, reason: string) {
    super(`RLVR isolation tier "${tier}" unavailable for trust="${trust}": ${reason}`);
    this.name = "RlvrIsolationUnavailableError";
    this.tier = tier;
    this.trust = trust;
    this.reason = reason;
  }
}

/**
 * Thrown when a sandbox workspace or module path fails containment or sanitization checks.
 */
export class RlvrIsolationPathError extends Error {
  public readonly targetPath: string;

  constructor(message: string, targetPath: string) {
    super(message);
    this.name = "RlvrIsolationPathError";
    this.targetPath = targetPath;
  }
}

function clampPositiveInt(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return Math.floor(value);
}

function clampPositiveNumber(value: number | undefined, fallback: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return fallback;
  }
  return value;
}

function buildSanitizedEnv(overrides?: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
  };
  if (!overrides) {
    return sanitized;
  }
  for (const key of Object.keys(overrides).sort()) {
    const val = overrides[key];
    if (val === undefined) {
      continue;
    }
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || key.includes("\0") || val.includes("\0")) {
      throw new RlvrIsolationPathError(`Invalid sandbox environment variable "${key}"`, key);
    }
    sanitized[key] = val;
  }
  return sanitized;
}

function assertCleanPathToken(raw: string, label: string, disallowDelimiters: string[] = []): void {
  if (raw.length === 0 || raw.includes("\0")) {
    throw new RlvrIsolationPathError(`Invalid ${label}: path must be non-empty without null bytes`, raw);
  }
  for (const delim of disallowDelimiters) {
    if (raw.includes(delim)) {
      throw new RlvrIsolationPathError(`Invalid ${label} "${raw}": disallowed delimiter "${delim}"`, raw);
    }
  }
}

function isPathContained(rootDir: string, targetPath: string): boolean {
  const rel = path.relative(rootDir, targetPath);
  if (rel === "") {
    return true;
  }
  return rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function assertContainedRealpathIfExists(rootDir: string, targetPath: string, label: string): void {
  if (!existsSync(rootDir) || !existsSync(targetPath)) {
    return;
  }
  const realRoot = realpathSync(rootDir);
  const realTarget = realpathSync(targetPath);
  if (!isPathContained(realRoot, realTarget)) {
    throw new RlvrIsolationPathError(
      `${label} "${targetPath}" resolves via symlink outside workspace root "${rootDir}"`,
      targetPath,
    );
  }
}

function resolveContainedWorkspace(
  workspaceDir: string | undefined,
  workspaceRoot: string | undefined,
  disallowDelimiters: string[] = [],
): string | undefined {
  const resolvedRoot = workspaceRoot !== undefined ? path.resolve(workspaceRoot) : undefined;
  if (resolvedRoot !== undefined) {
    assertCleanPathToken(resolvedRoot, "workspaceRoot", disallowDelimiters);
  }
  if (workspaceDir === undefined) {
    return resolvedRoot;
  }
  assertCleanPathToken(workspaceDir, "workspaceDir", disallowDelimiters);
  const resolvedWorkspace =
    resolvedRoot !== undefined ? path.resolve(resolvedRoot, workspaceDir) : path.resolve(workspaceDir);
  assertCleanPathToken(resolvedWorkspace, "workspaceDir", disallowDelimiters);

  if (resolvedRoot !== undefined) {
    if (!isPathContained(resolvedRoot, resolvedWorkspace)) {
      throw new RlvrIsolationPathError(
        `Workspace directory "${workspaceDir}" escapes allowed root "${resolvedRoot}"`,
        workspaceDir,
      );
    }
    assertContainedRealpathIfExists(resolvedRoot, resolvedWorkspace, "Workspace directory");
  }
  return resolvedWorkspace;
}

export function defaultExecProbe(file: string, args: string[], timeoutMs: number): Promise<ExecProbeOutcome> {
  const MAX_BUFFER_CHARS = 256 * 1024;
  return new Promise<ExecProbeOutcome>((resolve) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(file, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (err) {
      resolve({
        ok: false,
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    let settled = false;
    let stdout = "";
    let stderr = "";
    let exitGraceTimer: ReturnType<typeof setTimeout> | undefined;

    const finish = (outcome: ExecProbeOutcome) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeoutTimer);
      if (exitGraceTimer) {
        clearTimeout(exitGraceTimer);
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      try {
        child.unref();
      } catch {
        // Ignore if already exited or unsupported
      }
      resolve(outcome);
    };

    const timeoutTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore if child already exited
      }
      finish({ ok: false, stdout: "", stderr: "probe timed out" });
    }, timeoutMs);
    timeoutTimer.unref();

    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stdout?.on("data", (chunk: Buffer | string) => {
      if (stdout.length < MAX_BUFFER_CHARS) {
        stdout += chunk.toString().slice(0, MAX_BUFFER_CHARS - stdout.length);
      }
    });
    child.stderr?.on("data", (chunk: Buffer | string) => {
      if (stderr.length < MAX_BUFFER_CHARS) {
        stderr += chunk.toString().slice(0, MAX_BUFFER_CHARS - stderr.length);
      }
    });

    child.once("error", (err) => {
      finish({ ok: false, stdout: "", stderr: err.message });
    });
    child.once("close", (code, signal) => {
      finish({ ok: code === 0 && signal === null, stdout, stderr });
    });
    child.once("exit", (code, signal) => {
      if (settled) {
        return;
      }
      // Detached grandchildren (e.g. podman's catatonit pause process) can inherit
      // stdout/stderr pipes and prevent `close` from ever firing after the direct child exits.
      exitGraceTimer = setTimeout(() => {
        finish({ ok: code === 0 && signal === null, stdout, stderr });
      }, 50);
      exitGraceTimer.unref();
    });
  });
}

function parseVersionLine(stdout: string): string | undefined {
  const line = stdout
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0);
  return line;
}

function detectRunscSupport(stdout: string): boolean {
  if (/\brunsc\b/i.test(stdout)) {
    return true;
  }
  return false;
}

/**
 * Probes host isolation capabilities (`worker_threads`, `wasmtime`, `runsc`, `podman`, `docker`)
 * concurrently using fast, bounded `execFile` checks so it never hangs.
 */
export async function probeIsolationCapabilities(
  options: ProbeIsolationOptions = {},
): Promise<RlvrIsolationCapabilities> {
  const timeoutMs = clampPositiveInt(options.timeoutMs, DEFAULT_PROBE_TIMEOUT_MS);
  const probe = options.execProbe ?? defaultExecProbe;
  const workerThread = typeof Worker === "function";

  const [wasmtimeRes, runscRes, podmanRes, dockerRes] = await Promise.all([
    probe("wasmtime", ["--version"], timeoutMs),
    probe("runsc", ["--version"], timeoutMs),
    probe("podman", ["info", "--format", "{{.Host.OCIRuntime.Name}}"], timeoutMs),
    probe("docker", ["info", "--format", "{{json .Runtimes}}"], timeoutMs),
  ]);

  const wasmtimeCli = wasmtimeRes.ok;
  const wasmtimeVersion = wasmtimeCli ? parseVersionLine(wasmtimeRes.stdout) : undefined;

  const hasRunscBinary = runscRes.ok;
  const podmanAvailable = podmanRes.ok;
  const dockerAvailable = dockerRes.ok;

  const dockerHasRunsc = dockerAvailable && detectRunscSupport(dockerRes.stdout);
  const podmanHasRunsc = podmanAvailable && detectRunscSupport(podmanRes.stdout);

  let containerRuntime: "runsc" | "podman" | "docker" | null = null;
  let gvisorAvailable = false;

  if (dockerHasRunsc) {
    containerRuntime = "docker";
    gvisorAvailable = true;
  } else if (podmanHasRunsc) {
    containerRuntime = "podman";
    gvisorAvailable = true;
  } else if (podmanAvailable) {
    // Prefer rootless Podman over non-gVisor Docker for untrusted native workloads.
    containerRuntime = "podman";
    gvisorAvailable = false;
  } else if (hasRunscBinary) {
    containerRuntime = "runsc";
    gvisorAvailable = true;
  } else if (dockerAvailable) {
    containerRuntime = "docker";
    gvisorAvailable = false;
  }

  return {
    workerThread,
    wasmtimeCli,
    ...(wasmtimeVersion !== undefined ? { wasmtimeVersion } : {}),
    containerRuntime,
    gvisorAvailable,
  };
}

function runIsolatedSubprocess(spec: RlvrIsolationCommandSpec): Promise<RlvrCommandExecutionResult> {
  return new Promise<RlvrCommandExecutionResult>((resolve, reject) => {
    const startedAt = performance.now();
    const controller = new AbortController();
    let timedOut = false;

    const child = execFile(
      spec.executable,
      spec.args,
      {
        env: spec.env,
        cwd: spec.cwd,
        timeout: spec.timeoutMs,
        signal: controller.signal,
        windowsHide: true,
        killSignal: "SIGKILL",
        maxBuffer: 4 * 1024 * 1024,
      },
      (err, stdout, stderr) => {
        const elapsedMs = performance.now() - startedAt;
        const outStr = typeof stdout === "string" ? stdout : "";
        const errStr = typeof stderr === "string" ? stderr : "";

        if (err === null) {
          resolve({
            ok: true,
            exitCode: 0,
            signal: null,
            stdout: outStr,
            stderr: errStr,
            timedOut: false,
            elapsedMs,
            spec,
          });
          return;
        }

        const errObj = err as NodeJS.ErrnoException & {
          killed?: boolean;
          signal?: NodeJS.Signals | null;
          code?: string | number | undefined;
        };

        if (errObj.code === "ENOENT") {
          reject(errObj);
          return;
        }

        const wasTimedOut = timedOut || errObj.killed === true || errObj.name === "AbortError";
        const exitCode = typeof errObj.code === "number" ? errObj.code : null;
        const signal = errObj.signal ?? null;

        resolve({
          ok: false,
          exitCode,
          signal,
          stdout: outStr,
          stderr: errStr || err.message,
          timedOut: wasTimedOut,
          elapsedMs,
          spec,
        });
      },
    );

    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
      if (!child.killed) {
        child.kill("SIGKILL");
      }
    }, spec.timeoutMs + 25);
    timer.unref();
    child.on("exit", () => {
      clearTimeout(timer);
    });
  });
}

/**
 * In-process V8 worker-thread isolation driver backed by `RlvrWorkerPool`.
 */
export class WorkerThreadIsolationDriver implements RlvrIsolationDriver {
  public readonly tier: RlvrIsolationTier = "worker_thread";

  private readonly externalPool: RlvrWorkerPool | undefined;
  private readonly poolOptions: RlvrWorkerPoolOptions;
  private readonly defaultTimeoutMs: number;
  private readonly maxMemoryMb: number;
  private ownedPool: RlvrWorkerPool | null = null;
  private disposed = false;

  constructor(options: WorkerThreadIsolationDriverOptions = {}) {
    this.externalPool = options.pool;
    this.defaultTimeoutMs = clampPositiveInt(
      options.defaultTimeoutMs ?? options.poolOptions?.defaultTimeoutMs,
      DEFAULT_ISOLATION_TIMEOUT_MS,
    );
    this.maxMemoryMb = clampPositiveInt(
      options.maxMemoryMb ?? options.poolOptions?.maxMemoryMb ?? undefined,
      DEFAULT_ISOLATION_MEMORY_MB,
    );
    this.poolOptions = {
      ...options.poolOptions,
      defaultTimeoutMs: this.defaultTimeoutMs,
      maxMemoryMb: this.maxMemoryMb,
    };
  }

  public buildCommandSpec(request: RlvrIsolationCommandRequest = {}): RlvrIsolationCommandSpec {
    const memoryLimitMb = clampPositiveInt(request.memoryLimitMb, this.maxMemoryMb);
    const timeoutMs = clampPositiveInt(request.timeoutMs, this.defaultTimeoutMs);
    const workspaceDir = resolveContainedWorkspace(request.workspaceDir, undefined);
    const env = buildSanitizedEnv(request.env);

    return {
      tier: this.tier,
      executable: process.execPath,
      args: [`--max-old-space-size=${memoryLimitMb}`, "--input-type=module", "-e", "/* rlvr-worker-thread */"],
      env,
      ...(workspaceDir !== undefined ? { cwd: workspaceDir, preopenWorkspaceDir: workspaceDir } : {}),
      timeoutMs,
      memoryLimitMb,
      allowNetwork: false,
    };
  }

  public async executeInWorker<TResult = unknown>(
    task: RlvrWorkerTask,
    timeoutMs?: number,
  ): Promise<RlvrWorkerResult<TResult>> {
    if (this.disposed) {
      return {
        status: "error",
        error: "WorkerThreadIsolationDriver has been disposed",
        elapsedMs: 0,
        workerId: -1,
      };
    }
    const pool = this.getOrCreatePool();
    return pool.exec<TResult>(task, timeoutMs ?? this.defaultTimeoutMs);
  }

  public async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.ownedPool !== null) {
      await this.ownedPool.shutdown();
      this.ownedPool = null;
    } else if (this.externalPool !== undefined) {
      await this.externalPool.shutdown();
    }
  }

  private getOrCreatePool(): RlvrWorkerPool {
    if (this.externalPool !== undefined) {
      return this.externalPool;
    }
    if (this.ownedPool === null) {
      this.ownedPool = new RlvrWorkerPool(this.poolOptions);
    }
    return this.ownedPool;
  }
}

/**
 * Deterministic `wasmtime` CLI isolation driver enforcing instruction fuel, linear memory limits,
 * zero network, and capability-scoped `/workspace` directory preopening.
 */
export class WasiFuelIsolationDriver implements RlvrIsolationDriver {
  public readonly tier: RlvrIsolationTier = "wasi_fuel";

  private readonly executable: string;
  private readonly defaultFuelBudget: number;
  private readonly defaultMemoryLimitMb: number;
  private readonly defaultTimeoutMs: number;
  private readonly workspaceRoot: string | undefined;
  private readonly failClosed: boolean;
  private readonly wasmtimeAvailable: boolean | undefined;

  constructor(options: WasiFuelIsolationDriverOptions = {}) {
    this.executable = options.executable ?? "wasmtime";
    this.defaultFuelBudget = clampPositiveInt(options.fuelBudget, DEFAULT_WASI_FUEL_BUDGET);
    this.defaultMemoryLimitMb = clampPositiveInt(options.memoryLimitMb, DEFAULT_ISOLATION_MEMORY_MB);
    this.defaultTimeoutMs = clampPositiveInt(options.timeoutMs, DEFAULT_ISOLATION_TIMEOUT_MS);
    this.workspaceRoot = options.workspaceRoot !== undefined ? path.resolve(options.workspaceRoot) : undefined;
    this.failClosed = options.failClosed !== false;
    this.wasmtimeAvailable = options.wasmtimeAvailable;
  }

  public buildCommandSpec(request: RlvrIsolationCommandRequest = {}): RlvrIsolationCommandSpec {
    const fuelBudget = clampPositiveInt(request.fuelBudget, this.defaultFuelBudget);
    const memoryLimitMb = clampPositiveInt(request.memoryLimitMb, this.defaultMemoryLimitMb);
    const memoryLimitBytes = memoryLimitMb * 1024 * 1024;
    const timeoutMs = clampPositiveInt(request.timeoutMs, this.defaultTimeoutMs);
    const env = buildSanitizedEnv(request.env);

    const rawModulePath = request.modulePath;
    if (rawModulePath === undefined || rawModulePath.trim().length === 0) {
      throw new RlvrIsolationPathError("WasiFuelIsolationDriver requires a non-empty modulePath", rawModulePath ?? "");
    }
    assertCleanPathToken(rawModulePath, "modulePath");

    let preopenDir = resolveContainedWorkspace(request.workspaceDir, this.workspaceRoot, ["::"]);
    if (preopenDir === undefined) {
      // No explicit workspace was passed; default capability scope to the module's parent dir
      // while rejecting any relative `..` traversal escaping the current working directory.
      const resolvedFallbackModule = path.resolve(rawModulePath);
      if (!path.isAbsolute(rawModulePath) && !isPathContained(process.cwd(), resolvedFallbackModule)) {
        throw new RlvrIsolationPathError(
          `WASM module path "${rawModulePath}" escapes working directory`,
          rawModulePath,
        );
      }
      preopenDir = path.dirname(resolvedFallbackModule);
      assertCleanPathToken(preopenDir, "preopenWorkspaceDir", ["::"]);
    }

    const resolvedModule = path.resolve(preopenDir, rawModulePath);
    if (!isPathContained(preopenDir, resolvedModule)) {
      throw new RlvrIsolationPathError(
        `WASM module path "${rawModulePath}" escapes preopened workspace "${preopenDir}"`,
        rawModulePath,
      );
    }
    assertContainedRealpathIfExists(preopenDir, resolvedModule, "WASM module");

    const moduleArgs = request.args ?? request.command ?? [];
    const args: string[] = [
      "run",
      "--fuel",
      String(fuelBudget),
      "--W",
      `max-memory-size=${memoryLimitBytes}`,
      "-S",
      "inherit-network=n",
      `--dir=${preopenDir}::/workspace`,
    ];

    for (const key of Object.keys(env).sort()) {
      const value = env[key];
      if (value !== undefined) {
        args.push("--env", `${key}=${value}`);
      }
    }

    args.push("--", resolvedModule, ...moduleArgs);

    return {
      tier: this.tier,
      executable: this.executable,
      args,
      env,
      cwd: preopenDir,
      timeoutMs,
      fuelBudget,
      memoryLimitMb,
      allowNetwork: false,
      preopenWorkspaceDir: preopenDir,
    };
  }

  public async executeWasmCommand(request: RlvrIsolationCommandRequest): Promise<RlvrCommandExecutionResult> {
    const spec = this.buildCommandSpec(request);

    if (this.wasmtimeAvailable === false) {
      if (this.failClosed) {
        throw new RlvrIsolationUnavailableError(
          this.tier,
          "untrusted_wasm",
          "wasmtime CLI is unavailable and failClosed is enabled",
        );
      }
      return {
        ok: false,
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "wasmtime CLI is unavailable",
        timedOut: false,
        elapsedMs: 0,
        spec,
      };
    }

    try {
      return await runIsolatedSubprocess(spec);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        if (this.failClosed) {
          throw new RlvrIsolationUnavailableError(
            this.tier,
            "untrusted_wasm",
            `wasmtime executable "${spec.executable}" was not found`,
          );
        }
        return {
          ok: false,
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: `wasmtime executable "${spec.executable}" was not found`,
          timedOut: false,
          elapsedMs: 0,
          spec,
        };
      }
      throw err;
    }
  }

  public executeCommand(request: RlvrIsolationCommandRequest): Promise<RlvrCommandExecutionResult> {
    return this.executeWasmCommand(request);
  }
}

/**
 * Rootless, hardened OCI container isolation driver (with `--runtime=runsc` when gVisor is present)
 * for untrusted native and C99 SiL workloads.
 */
export class ContainerIsolationDriver implements RlvrIsolationDriver {
  public readonly tier: RlvrIsolationTier = "container_gvisor";

  private readonly configuredRuntime: "runsc" | "podman" | "docker" | null | undefined;
  private readonly gvisorAvailable: boolean;
  private readonly defaultImage: string;
  private readonly defaultMemoryLimitMb: number;
  private readonly pidsLimit: number;
  private readonly cpus: number;
  private readonly defaultTimeoutMs: number;
  private readonly workspaceRoot: string | undefined;
  private readonly failClosed: boolean;
  private readonly user: string;

  constructor(options: ContainerIsolationDriverOptions = {}) {
    this.configuredRuntime = options.runtime;
    this.gvisorAvailable = options.gvisorAvailable === true || options.runtime === "runsc";
    this.defaultImage = options.defaultImage ?? DEFAULT_CONTAINER_IMAGE;
    this.defaultMemoryLimitMb = clampPositiveInt(options.memoryLimitMb, DEFAULT_ISOLATION_MEMORY_MB);
    this.pidsLimit = clampPositiveInt(options.pidsLimit, DEFAULT_CONTAINER_PIDS_LIMIT);
    this.cpus = clampPositiveNumber(options.cpus, DEFAULT_CONTAINER_CPUS);
    this.defaultTimeoutMs = clampPositiveInt(options.timeoutMs, DEFAULT_ISOLATION_TIMEOUT_MS);
    this.workspaceRoot = options.workspaceRoot !== undefined ? path.resolve(options.workspaceRoot) : undefined;
    this.failClosed = options.failClosed !== false;
    this.user = options.user ?? DEFAULT_CONTAINER_USER;
  }

  public buildCommandSpec(request: RlvrIsolationCommandRequest = {}): RlvrIsolationCommandSpec {
    if (this.configuredRuntime === null && this.failClosed) {
      throw new RlvrIsolationUnavailableError(
        this.tier,
        "untrusted_native",
        "No rootless or gVisor container runtime is available and failClosed is enabled",
      );
    }

    const executable = this.configuredRuntime ?? "docker";
    const memoryLimitMb = clampPositiveInt(request.memoryLimitMb, this.defaultMemoryLimitMb);
    const timeoutMs = clampPositiveInt(request.timeoutMs, this.defaultTimeoutMs);
    const env = buildSanitizedEnv(request.env);
    const preopenDir = resolveContainedWorkspace(request.workspaceDir, this.workspaceRoot, [","]);
    const image = request.image ?? this.defaultImage;
    if (image.trim().length === 0 || image.includes("\0")) {
      throw new RlvrIsolationPathError("Container image reference must be non-empty", image);
    }

    const args: string[] = [
      "run",
      "--rm",
      "--network=none",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      `--pids-limit=${this.pidsLimit}`,
      `--memory=${memoryLimitMb}m`,
      `--cpus=${this.cpus}`,
      `--user=${this.user}`,
    ];

    if (this.gvisorAvailable) {
      args.push("--runtime=runsc");
    }

    if (preopenDir !== undefined) {
      args.push("--mount", `type=bind,source=${preopenDir},target=/workspace,readonly`, "--workdir", "/workspace");
    }

    for (const key of Object.keys(env).sort()) {
      const value = env[key];
      if (value !== undefined) {
        args.push("--env", `${key}=${value}`);
      }
    }

    const commandArgs = request.command ?? request.args ?? [];
    args.push(image, ...commandArgs);

    return {
      tier: this.tier,
      executable,
      args,
      env,
      ...(preopenDir !== undefined ? { cwd: preopenDir, preopenWorkspaceDir: preopenDir } : {}),
      timeoutMs,
      memoryLimitMb,
      allowNetwork: false,
    };
  }

  public async executeCommand(request: RlvrIsolationCommandRequest): Promise<RlvrCommandExecutionResult> {
    if (this.configuredRuntime === null) {
      if (this.failClosed) {
        throw new RlvrIsolationUnavailableError(
          this.tier,
          "untrusted_native",
          "No rootless or gVisor container runtime is available and failClosed is enabled",
        );
      }
      const fallbackSpec = this.buildCommandSpec(request);
      return {
        ok: false,
        exitCode: null,
        signal: null,
        stdout: "",
        stderr: "No container runtime is available",
        timedOut: false,
        elapsedMs: 0,
        spec: fallbackSpec,
      };
    }

    const spec = this.buildCommandSpec(request);

    if (this.configuredRuntime === undefined) {
      const caps = await probeIsolationCapabilities();
      if (caps.containerRuntime === null && !caps.gvisorAvailable) {
        if (this.failClosed) {
          throw new RlvrIsolationUnavailableError(
            this.tier,
            "untrusted_native",
            "No rootless or gVisor container runtime is available and failClosed is enabled",
          );
        }
        return {
          ok: false,
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: "No container runtime is available",
          timedOut: false,
          elapsedMs: 0,
          spec,
        };
      }
    }

    try {
      return await runIsolatedSubprocess(spec);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT") {
        if (this.failClosed) {
          throw new RlvrIsolationUnavailableError(
            this.tier,
            "untrusted_native",
            `Container runtime "${spec.executable}" was not found`,
          );
        }
        return {
          ok: false,
          exitCode: null,
          signal: null,
          stdout: "",
          stderr: `Container runtime "${spec.executable}" was not found`,
          timedOut: false,
          elapsedMs: 0,
          spec,
        };
      }
      throw err;
    }
  }
}

function createWorkerThreadDriver(policy: RlvrIsolationPolicy): WorkerThreadIsolationDriver {
  return new WorkerThreadIsolationDriver({
    defaultTimeoutMs: policy.timeoutMs,
    maxMemoryMb: policy.memoryLimitMb,
  });
}

function createWasiFuelDriver(
  policy: RlvrIsolationPolicy,
  capabilities: RlvrIsolationCapabilities,
): WasiFuelIsolationDriver {
  return new WasiFuelIsolationDriver({
    fuelBudget: policy.fuelBudget,
    memoryLimitMb: policy.memoryLimitMb,
    timeoutMs: policy.timeoutMs,
    failClosed: policy.failClosed,
    wasmtimeAvailable: capabilities.wasmtimeCli,
  });
}

function createContainerDriver(
  policy: RlvrIsolationPolicy,
  capabilities: RlvrIsolationCapabilities,
): ContainerIsolationDriver {
  const runtime = capabilities.containerRuntime ?? (capabilities.gvisorAvailable ? "runsc" : null);
  return new ContainerIsolationDriver({
    runtime,
    gvisorAvailable: capabilities.gvisorAvailable,
    memoryLimitMb: policy.memoryLimitMb,
    timeoutMs: policy.timeoutMs,
    failClosed: policy.failClosed,
  });
}

function hasContainerOrGvisor(capabilities: RlvrIsolationCapabilities): boolean {
  return (
    capabilities.gvisorAvailable ||
    capabilities.containerRuntime === "runsc" ||
    capabilities.containerRuntime === "podman" ||
    capabilities.containerRuntime === "docker"
  );
}

/**
 * Selects the strongest compliant isolation driver for the given workload trust policy and
 * host capabilities, enforcing fail-closed semantics for untrusted native and WASM workloads.
 */
export async function selectIsolationDriver(
  policy: RlvrIsolationPolicy,
  capabilities?: RlvrIsolationCapabilities,
): Promise<RlvrIsolationDriver> {
  const caps = capabilities ?? (await probeIsolationCapabilities());
  const failClosed = policy.failClosed !== false;

  if (policy.trust === "untrusted_native") {
    if (hasContainerOrGvisor(caps)) {
      return createContainerDriver(policy, caps);
    }
    if (failClosed) {
      throw new RlvrIsolationUnavailableError(
        "container_gvisor",
        policy.trust,
        "untrusted_native workloads require gVisor (runsc) or a rootless container runtime; refusing worker_thread fallback",
      );
    }
    if (caps.workerThread) {
      return createWorkerThreadDriver(policy);
    }
    throw new RlvrIsolationUnavailableError(
      "worker_thread",
      policy.trust,
      "Neither container runtime nor worker_threads is available",
    );
  }

  if (policy.trust === "untrusted_wasm") {
    if (policy.preferredTier === "container_gvisor" && hasContainerOrGvisor(caps)) {
      return createContainerDriver(policy, caps);
    }
    if (caps.wasmtimeCli) {
      if (policy.preferredTier === "worker_thread" && !failClosed && caps.workerThread) {
        return createWorkerThreadDriver(policy);
      }
      return createWasiFuelDriver(policy, caps);
    }
    if (policy.failClosed === false && caps.workerThread) {
      return createWorkerThreadDriver(policy);
    }
    throw new RlvrIsolationUnavailableError(
      "wasi_fuel",
      policy.trust,
      "wasmtime CLI is unavailable for untrusted_wasm workload and failClosed is not disabled",
    );
  }

  // trusted_local
  if (policy.preferredTier === "container_gvisor") {
    if (hasContainerOrGvisor(caps)) {
      return createContainerDriver(policy, caps);
    }
    if (policy.failClosed === true) {
      throw new RlvrIsolationUnavailableError(
        "container_gvisor",
        policy.trust,
        "Preferred tier container_gvisor is unavailable and failClosed=true",
      );
    }
  }

  if (policy.preferredTier === "wasi_fuel") {
    if (caps.wasmtimeCli) {
      return createWasiFuelDriver(policy, caps);
    }
    if (policy.failClosed === true) {
      throw new RlvrIsolationUnavailableError(
        "wasi_fuel",
        policy.trust,
        "Preferred tier wasi_fuel is unavailable and failClosed=true",
      );
    }
  }

  if (caps.workerThread) {
    return createWorkerThreadDriver(policy);
  }

  throw new RlvrIsolationUnavailableError("worker_thread", policy.trust, "worker_threads capability is unavailable");
}
