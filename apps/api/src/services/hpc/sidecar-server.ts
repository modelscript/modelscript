// SPDX-License-Identifier: AGPL-3.0-or-later

import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { logger } from "../../util/logger.js";

export type SidecarJobState = "RUNNING" | "COMPLETED" | "FAILED" | "CANCELLED";

export interface SidecarServerOptions {
  token?: string | undefined;
  scratchRoot?: string | undefined;
  maxConcurrentJobs?: number | undefined;
  defaultMaxWallClockSeconds?: number | undefined;
  maxCompletedRecords?: number | undefined;
  allowedEnvKeys?: readonly string[] | undefined;
  allowedCommands?: readonly string[] | undefined;
}

export interface SidecarSubmitPayload {
  jobId: string;
  command: string;
  args: string[];
  workingDir: string;
  env?: Record<string, string> | undefined;
  maxWallClockSeconds?: number | undefined;
}

export interface SidecarJobStatusResponse {
  jobId: string;
  state: SidecarJobState;
  exitCode: number | null;
  wallClockSeconds: number;
  startedAt: string;
  finishedAt: string | null;
}

interface InternalSidecarJob {
  jobId: string;
  workingDir: string;
  state: SidecarJobState;
  exitCode: number | null;
  startedAtMs: number;
  startedAt: string;
  finishedAtMs: number | null;
  finishedAt: string | null;
  child: ChildProcess;
  logStream: fs.WriteStream;
  timeoutTimer?: NodeJS.Timeout | undefined;
  killTimer?: NodeJS.Timeout | undefined;
}

const DEFAULT_ALLOWED_JOB_ENV_KEYS = new Set([
  "LANG",
  "LC_ALL",
  "TZ",
  "OMP_NUM_THREADS",
  "OPENBLAS_NUM_THREADS",
  "MKL_NUM_THREADS",
  "NUMEXPR_NUM_THREADS",
  "VECLIB_MAXIMUM_THREADS",
  "JULIA_NUM_THREADS",
  "OPENMODELICALIBRARY",
  "LOG_LEVEL",
  "NO_COLOR",
  "TERM",
]);

const MAX_BODY_BYTES = 1024 * 1024;
const MAX_WALL_CLOCK_CEILING_SECONDS = 86_400;
const SAFE_JOB_ID_RE = /^[a-zA-Z0-9_.-]{1,128}$/;
const SAFE_BARE_COMMAND_RE = /^[a-zA-Z0-9._+-]+$/;
const DEFAULT_ALLOWED_COMMANDS = new Set<string>([
  "msx-hpc-worker",
  "omc",
  "SU2_CFD",
  "ccx",
  "CalculiX",
  "gmsh",
  "openfoam",
  "simpleFoam",
  "interFoam",
  "ElmerSolver",
  "fmu-runner",
  "ModelScript",
]);
const TRUSTED_COMMAND_PREFIXES = ["/usr/bin/", "/usr/local/bin/", "/bin/", "/opt/"];

function resolveAllowedCommands(optionCommands?: readonly string[]): Set<string> {
  if (optionCommands) {
    return new Set(optionCommands.map((c) => c.trim()).filter(Boolean));
  }
  const envRaw = process.env["SIDECAR_ALLOWED_COMMANDS"];
  if (envRaw && envRaw.trim().length > 0) {
    return new Set(
      envRaw
        .split(",")
        .map((c) => c.trim())
        .filter(Boolean),
    );
  }
  return new Set(DEFAULT_ALLOWED_COMMANDS);
}

function isAllowedSidecarCommand(command: string, allowed: ReadonlySet<string>): boolean {
  if (!command || command.includes("\0") || command.startsWith("-") || /\s/.test(command)) {
    return false;
  }
  if (allowed.has(command)) {
    return true;
  }
  if (command.includes("/") || command.includes("\\")) {
    if (!command.startsWith("/") || command.includes("..")) {
      return false;
    }
    const normalized = path.posix.normalize(command);
    if (normalized !== command) {
      return false;
    }
    const base = path.posix.basename(normalized);
    return TRUSTED_COMMAND_PREFIXES.some((prefix) => normalized.startsWith(prefix)) && allowed.has(base);
  }
  return SAFE_BARE_COMMAND_RE.test(command) && allowed.has(command);
}

function isSafeJobId(jobId: string): boolean {
  return SAFE_JOB_ID_RE.test(jobId) && !jobId.startsWith("-") && !jobId.includes("..");
}

function isWithinDirectory(parentDir: string, candidateDir: string): boolean {
  const rel = path.relative(parentDir, candidateDir);
  if (rel === "") return true;
  if (path.isAbsolute(rel)) return false;
  return rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

/**
 * Resolves `workingDir` and verifies both lexical containment and realpath/symlink
 * containment within `scratchRoot`. Creates `workingDir` only after validation passes.
 */
function validateAndPrepareWorkingDir(scratchRoot: string, workingDir: string): string {
  const resolvedScratch = path.resolve(scratchRoot);
  fs.mkdirSync(resolvedScratch, { recursive: true });
  const realScratch = fs.realpathSync(resolvedScratch);

  const resolvedTarget = path.resolve(workingDir);
  if (!isWithinDirectory(resolvedScratch, resolvedTarget) && !isWithinDirectory(realScratch, resolvedTarget)) {
    throw new Error("workingDir must reside inside scratchRoot");
  }

  // Walk up to the nearest existing ancestor to defeat symlinks in intermediate directories
  let probe = resolvedTarget;
  while (!fs.existsSync(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    probe = parent;
  }

  if (fs.existsSync(probe)) {
    const realProbe = fs.realpathSync(probe);
    if (!isWithinDirectory(realScratch, realProbe)) {
      throw new Error("workingDir resolves outside scratchRoot");
    }
  }

  if (fs.existsSync(resolvedTarget)) {
    const stat = fs.lstatSync(resolvedTarget);
    if (stat.isSymbolicLink()) {
      const realTarget = fs.realpathSync(resolvedTarget);
      if (!isWithinDirectory(realScratch, realTarget)) {
        throw new Error("workingDir symlink resolves outside scratchRoot");
      }
    }
    if (!fs.statSync(resolvedTarget).isDirectory()) {
      throw new Error("workingDir exists and is not a directory");
    }
  } else {
    fs.mkdirSync(resolvedTarget, { recursive: true });
  }

  const realFinal = fs.realpathSync(resolvedTarget);
  if (!isWithinDirectory(realScratch, realFinal)) {
    throw new Error("workingDir escapes scratchRoot");
  }
  return realFinal;
}

function constantTimeTokenMatch(provided: string, expected: string): boolean {
  if (!provided || !expected) return false;
  const providedDigest = crypto.createHash("sha256").update(provided, "utf8").digest();
  const expectedDigest = crypto.createHash("sha256").update(expected, "utf8").digest();
  return crypto.timingSafeEqual(providedDigest, expectedDigest);
}

function sendJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req: http.IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    req.on("data", (chunk: Buffer) => {
      if (settled) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_BODY_BYTES) {
        settled = true;
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw) as unknown);
      } catch {
        reject(new Error("Invalid JSON body"));
      }
    });

    req.on("error", (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function buildSpawnEnv(
  workingDir: string,
  requestedEnv: Record<string, string> | undefined,
  allowedKeys: ReadonlySet<string>,
): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env["PATH"] || "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env["HOME"] || workingDir,
    TMPDIR: workingDir,
  };

  if (requestedEnv && typeof requestedEnv === "object") {
    for (const [key, value] of Object.entries(requestedEnv)) {
      if (typeof value !== "string") continue;
      if (!allowedKeys.has(key)) continue;
      env[key] = value.replace(/\0/g, "");
    }
  }

  return env;
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid && process.platform !== "win32") {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Process group may already have exited; fall back to direct child signal
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited
  }
}

/**
 * Creates an isolated, zero-DB, zero-secret HTTP job execution server for
 * simulation sidecar sandboxing.
 */
export function createSidecarServer(options: SidecarServerOptions = {}): http.Server {
  const token = (options.token !== undefined ? options.token : (process.env["SIM_SIDECAR_TOKEN"] ?? "")).trim();
  const scratchRoot = path.resolve(options.scratchRoot ?? (process.env["SIM_SIDECAR_SCRATCH_ROOT"] || "/tmp/sim-jobs"));
  const maxConcurrentJobs = Math.max(
    1,
    Math.floor(options.maxConcurrentJobs ?? (Number(process.env["SIM_SIDECAR_MAX_CONCURRENT_JOBS"]) || 4)),
  );
  const defaultMaxWallClockSeconds = Math.min(
    MAX_WALL_CLOCK_CEILING_SECONDS,
    Math.max(
      1,
      Math.floor(
        options.defaultMaxWallClockSeconds ?? (Number(process.env["SIM_SIDECAR_MAX_WALL_CLOCK_SECONDS"]) || 1800),
      ),
    ),
  );
  const maxCompletedRecords = Math.max(1, Math.floor(options.maxCompletedRecords ?? 500));
  const allowedEnvKeys = new Set<string>(options.allowedEnvKeys ?? DEFAULT_ALLOWED_JOB_ENV_KEYS);
  const allowedCommands = resolveAllowedCommands(options.allowedCommands);

  const jobs = new Map<string, InternalSidecarJob>();

  const countActiveJobs = (): number => {
    let active = 0;
    for (const job of jobs.values()) {
      if (job.state === "RUNNING") active++;
    }
    return active;
  };

  const pruneCompletedRecords = (): void => {
    let completedCount = 0;
    for (const job of jobs.values()) {
      if (job.state !== "RUNNING") completedCount++;
    }
    if (completedCount <= maxCompletedRecords) return;

    for (const [id, job] of jobs.entries()) {
      if (completedCount <= maxCompletedRecords) break;
      if (job.state !== "RUNNING") {
        jobs.delete(id);
        completedCount--;
      }
    }
  };

  const formatJobStatus = (job: InternalSidecarJob): SidecarJobStatusResponse => {
    const endMs = job.finishedAtMs ?? Date.now();
    const wallClockSeconds = Math.max(0, Math.round(((endMs - job.startedAtMs) / 1000) * 1000) / 1000);
    return {
      jobId: job.jobId,
      state: job.state,
      exitCode: job.exitCode,
      wallClockSeconds,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
    };
  };

  const server = http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const rawUrl = req.url || "/";
    let pathname = "/";
    try {
      pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
    } catch {
      sendJson(res, 400, { error: "Malformed request URL" });
      return;
    }

    // 1. Unauthenticated health probe (omit internal filesystem paths such as scratchRoot)
    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, {
        status: "ok",
        activeJobs: countActiveJobs(),
      });
      return;
    }

    // 2. Fail-closed Bearer token authentication on all other endpoints
    if (!token) {
      sendJson(res, 503, { error: "Sidecar authentication token (SIM_SIDECAR_TOKEN) is not configured" });
      return;
    }

    const authHeader = req.headers["authorization"];
    const bearerPrefix = "Bearer ";
    const providedToken =
      typeof authHeader === "string" && authHeader.startsWith(bearerPrefix)
        ? authHeader.slice(bearerPrefix.length).trim()
        : "";

    if (!constantTimeTokenMatch(providedToken, token)) {
      sendJson(res, 401, { error: "Unauthorized" });
      return;
    }

    // 3. POST /jobs — Submit and execute a job
    if (method === "POST" && pathname === "/jobs") {
      let bodyUnknown: unknown;
      try {
        bodyUnknown = await readJsonBody(req);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "Invalid request body";
        sendJson(res, msg === "Request body too large" ? 413 : 400, { error: msg });
        return;
      }

      if (!bodyUnknown || typeof bodyUnknown !== "object" || Array.isArray(bodyUnknown)) {
        sendJson(res, 400, { error: "Request body must be a JSON object" });
        return;
      }

      const payload = bodyUnknown as Record<string, unknown>;
      const jobId = typeof payload["jobId"] === "string" ? payload["jobId"].trim() : "";
      const command = typeof payload["command"] === "string" ? payload["command"].trim() : "";
      const workingDirRaw = typeof payload["workingDir"] === "string" ? payload["workingDir"].trim() : "";
      const argsRaw = payload["args"];
      const envRaw = payload["env"];
      const maxWallClockRaw = payload["maxWallClockSeconds"];

      if (!jobId || !isSafeJobId(jobId)) {
        sendJson(res, 400, { error: "Invalid or missing jobId" });
        return;
      }
      if (!command || command.includes("\0")) {
        sendJson(res, 400, { error: "Invalid or missing command" });
        return;
      }
      if (!isAllowedSidecarCommand(command, allowedCommands)) {
        sendJson(res, 400, { error: `Command '${command}' is not in the sidecar executable allowlist` });
        return;
      }
      if (!Array.isArray(argsRaw) || argsRaw.some((a) => typeof a !== "string" || a.includes("\0"))) {
        sendJson(res, 400, { error: "args must be an array of strings" });
        return;
      }
      if (!workingDirRaw) {
        sendJson(res, 400, { error: "Missing workingDir" });
        return;
      }

      const existing = jobs.get(jobId);
      if (existing && existing.state === "RUNNING") {
        sendJson(res, 409, { error: `Job '${jobId}' is already running` });
        return;
      }

      let safeWorkingDir: string;
      try {
        safeWorkingDir = validateAndPrepareWorkingDir(scratchRoot, workingDirRaw);
      } catch (err: unknown) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : "Invalid workingDir" });
        return;
      }

      if (countActiveJobs() >= maxConcurrentJobs) {
        sendJson(res, 429, { error: `Sidecar concurrency limit reached (${maxConcurrentJobs})` });
        return;
      }

      let requestedEnv: Record<string, string> | undefined;
      if (envRaw !== undefined) {
        if (!envRaw || typeof envRaw !== "object" || Array.isArray(envRaw)) {
          sendJson(res, 400, { error: "env must be a string map" });
          return;
        }
        requestedEnv = {};
        for (const [k, v] of Object.entries(envRaw as Record<string, unknown>)) {
          if (typeof v === "string") {
            requestedEnv[k] = v;
          }
        }
      }

      let maxWallClockSeconds = defaultMaxWallClockSeconds;
      if (maxWallClockRaw !== undefined) {
        if (typeof maxWallClockRaw !== "number" || !Number.isFinite(maxWallClockRaw) || maxWallClockRaw <= 0) {
          sendJson(res, 400, { error: "maxWallClockSeconds must be a positive number" });
          return;
        }
        maxWallClockSeconds = Math.min(maxWallClockRaw, defaultMaxWallClockSeconds, MAX_WALL_CLOCK_CEILING_SECONDS);
      }

      const logPath = path.join(safeWorkingDir, "output.log");
      const logStream = fs.createWriteStream(logPath, { flags: "a" });
      logStream.on("error", () => {
        // Ignore stream write errors if working directory is removed concurrently
      });

      const spawnEnv = buildSpawnEnv(safeWorkingDir, requestedEnv, allowedEnvKeys);
      const args = [...(argsRaw as string[])];

      const startedAtMs = Date.now();
      const startedAt = new Date(startedAtMs).toISOString();

      const child = spawn(command, args, {
        cwd: safeWorkingDir,
        shell: false,
        detached: process.platform !== "win32",
        env: spawnEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      child.stdout?.pipe(logStream, { end: false });
      child.stderr?.pipe(logStream, { end: false });

      const record: InternalSidecarJob = {
        jobId,
        workingDir: safeWorkingDir,
        state: "RUNNING",
        exitCode: null,
        startedAtMs,
        startedAt,
        finishedAtMs: null,
        finishedAt: null,
        child,
        logStream,
      };

      const clearTimers = () => {
        if (record.timeoutTimer) {
          clearTimeout(record.timeoutTimer);
          record.timeoutTimer = undefined;
        }
        if (record.killTimer) {
          clearTimeout(record.killTimer);
          record.killTimer = undefined;
        }
      };

      const timeoutMs = Math.max(1, Math.floor(maxWallClockSeconds * 1000));
      record.timeoutTimer = setTimeout(() => {
        if (record.state !== "RUNNING") return;
        record.state = "FAILED";
        record.exitCode = 124;
        record.finishedAtMs = Date.now();
        record.finishedAt = new Date(record.finishedAtMs).toISOString();
        logStream.write(`\n[sim-sidecar]: Job exceeded maxWallClockSeconds (${maxWallClockSeconds}s); sent SIGKILL.\n`);
        killProcessGroup(child, "SIGKILL");
      }, timeoutMs);
      record.timeoutTimer.unref?.();

      child.on("close", (code) => {
        clearTimers();
        const finishedMs = record.finishedAtMs ?? Date.now();
        record.finishedAtMs = finishedMs;
        record.finishedAt = record.finishedAt ?? new Date(finishedMs).toISOString();
        if (record.exitCode === null) {
          record.exitCode = code ?? (record.state === "CANCELLED" ? 137 : -1);
        }
        if (record.state === "RUNNING") {
          record.state = code === 0 ? "COMPLETED" : "FAILED";
        }
        logStream.end();
        pruneCompletedRecords();
      });

      child.on("error", (err) => {
        clearTimers();
        const finishedMs = record.finishedAtMs ?? Date.now();
        record.finishedAtMs = finishedMs;
        record.finishedAt = record.finishedAt ?? new Date(finishedMs).toISOString();
        if (record.state === "RUNNING") {
          record.state = "FAILED";
          record.exitCode = -1;
        }
        logStream.write(`\n[sim-sidecar]: Spawn error: ${err.message}\n`);
        logStream.end();
        pruneCompletedRecords();
      });

      // Replace any previous terminal record with same jobId so insertion order reflects newest run
      jobs.delete(jobId);
      jobs.set(jobId, record);

      sendJson(res, 201, {
        jobId: record.jobId,
        state: record.state,
        startedAt: record.startedAt,
      });
      return;
    }

    // 4. GET /jobs/:jobId and DELETE /jobs/:jobId
    if (pathname.startsWith("/jobs/")) {
      const encodedId = pathname.slice("/jobs/".length);
      if (!encodedId || encodedId.includes("/")) {
        sendJson(res, 404, { error: "Not found" });
        return;
      }

      let jobId: string;
      try {
        jobId = decodeURIComponent(encodedId);
      } catch {
        sendJson(res, 400, { error: "Invalid jobId encoding" });
        return;
      }

      if (!isSafeJobId(jobId)) {
        sendJson(res, 400, { error: "Invalid jobId" });
        return;
      }

      const record = jobs.get(jobId);
      if (!record) {
        sendJson(res, 404, { error: `Job '${jobId}' not found` });
        return;
      }

      if (method === "GET") {
        sendJson(res, 200, formatJobStatus(record));
        return;
      }

      if (method === "DELETE") {
        if (record.state !== "RUNNING") {
          sendJson(res, 200, { cancelled: false });
          return;
        }

        record.state = "CANCELLED";
        record.finishedAtMs = Date.now();
        record.finishedAt = new Date(record.finishedAtMs).toISOString();
        if (record.timeoutTimer) {
          clearTimeout(record.timeoutTimer);
          record.timeoutTimer = undefined;
        }

        killProcessGroup(record.child, "SIGTERM");
        record.killTimer = setTimeout(() => {
          if (record.child.exitCode === null && record.child.signalCode === null) {
            killProcessGroup(record.child, "SIGKILL");
          }
        }, 1500);
        record.killTimer.unref?.();

        sendJson(res, 200, { cancelled: true });
        return;
      }
    }

    sendJson(res, 404, { error: "Not found" });
  });

  server.on("close", () => {
    for (const job of jobs.values()) {
      if (job.timeoutTimer) {
        clearTimeout(job.timeoutTimer);
        job.timeoutTimer = undefined;
      }
      if (job.killTimer) {
        clearTimeout(job.killTimer);
        job.killTimer = undefined;
      }
      if (job.state === "RUNNING") {
        job.state = "CANCELLED";
        killProcessGroup(job.child, "SIGKILL");
      }
      job.logStream.end();
    }
  });

  return server;
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath || import.meta.url === `file://${process.argv[1] ?? ""}`) {
  const port = Number(process.env["SIM_SIDECAR_PORT"] || process.env["PORT"] || 8090);
  const host = process.env["SIM_SIDECAR_HOST"] || "0.0.0.0";
  const server = createSidecarServer();
  server.listen(port, host, () => {
    logger.info(`[sim-sidecar] Listening on http://${host}:${port}`);
  });
  let shuttingDown = false;
  const handleShutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`[sim-sidecar] Received ${signal}, shutting down...`);
    const forceTimer = setTimeout(() => process.exit(0), 5000);
    forceTimer.unref();
    server.close(() => process.exit(0));
  };
  process.on("SIGTERM", () => handleShutdown("SIGTERM"));
  process.on("SIGINT", () => handleShutdown("SIGINT"));
}
