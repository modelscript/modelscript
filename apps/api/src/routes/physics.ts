// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Physics simulation API routes.
 *
 * Handles CFD/FEA job submission, status polling, and result retrieval
 * with content-addressable upload deduplication for .step geometry files.
 */

import express, { type Router } from "express";
import multer from "multer";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { LibraryDatabase } from "../database.js";
import type { JobQueue } from "../jobs.js";
import { optionalAuth } from "../middleware/auth-middleware.js";
import { simulateRateLimiter } from "../middleware/rate-limiter.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import {
  assertComputeJobAccess,
  completeComputeJob,
  failComputeJob,
  formatComputeJobStatus,
  holdComputeEscrow,
  lookupComputeJobStatus,
  runComputePreflight,
  sendComputeJobResultFile,
} from "../services/compute-job-lifecycle.js";
import { HpcEngine } from "../services/hpc/hpc-engine.js";
import type { HpcJobSpec } from "../services/hpc/hpc-types.js";
import { enforceExportCompliance } from "../util/compliance.js";
import { AUTH_SECURITY } from "./openapi/schemas.js";

const PHYSICS_CACHE_DIR = path.join(process.cwd(), "data", "physics-cache");
const PHYSICS_UPLOAD_DIR = path.join(PHYSICS_CACHE_DIR, "uploads");
const DEFAULT_PHYSICS_CACHE_MAX_ENTRIES = 500;
const DEFAULT_PHYSICS_CACHE_MAX_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB

function getPhysicsCacheLimits(): { maxEntries: number; maxBytes: number } {
  const envEntries = Number(process.env["PHYSICS_CACHE_MAX_ENTRIES"]);
  const envBytes = Number(process.env["PHYSICS_CACHE_MAX_BYTES"]);
  return {
    maxEntries:
      Number.isFinite(envEntries) && envEntries > 0 ? Math.floor(envEntries) : DEFAULT_PHYSICS_CACHE_MAX_ENTRIES,
    maxBytes: Number.isFinite(envBytes) && envBytes > 0 ? Math.floor(envBytes) : DEFAULT_PHYSICS_CACHE_MAX_BYTES,
  };
}

/** Ensure cache directories exist. */
function ensureCacheDir(): void {
  if (!fs.existsSync(PHYSICS_CACHE_DIR)) {
    fs.mkdirSync(PHYSICS_CACHE_DIR, { recursive: true });
  }
  if (!fs.existsSync(PHYSICS_UPLOAD_DIR)) {
    fs.mkdirSync(PHYSICS_UPLOAD_DIR, { recursive: true });
  }
}

/** Compute SHA-256 hash of a buffer. */
function sha256(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

/** Compute SHA-256 hash of a file by streaming chunks from disk. */
async function sha256FileStream(filePath: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest("hex");
}

async function computeDirectorySizeBytes(dirPath: string): Promise<{ sizeBytes: number; mtimeMs: number }> {
  let sizeBytes = 0;
  let mtimeMs = 0;
  try {
    const dirStat = await fs.promises.stat(dirPath);
    mtimeMs = dirStat.mtimeMs;
    const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dirPath, entry.name);
      if (entry.isDirectory()) {
        const sub = await computeDirectorySizeBytes(fullPath);
        sizeBytes += sub.sizeBytes;
        if (sub.mtimeMs > mtimeMs) mtimeMs = sub.mtimeMs;
      } else if (entry.isFile()) {
        const st = await fs.promises.stat(fullPath);
        sizeBytes += st.size;
        if (st.mtimeMs > mtimeMs) mtimeMs = st.mtimeMs;
      }
    }
  } catch {
    // Ignore transient stat/readdir failures
  }
  return { sizeBytes, mtimeMs };
}

/** Evict oldest geometry cache entries when file count or disk quota exceeds limits. */
async function evictPhysicsCacheIfNeeded(preserveHashDir?: string): Promise<void> {
  const { maxEntries, maxBytes } = getPhysicsCacheLimits();
  let dirents: fs.Dirent[];
  try {
    dirents = await fs.promises.readdir(PHYSICS_CACHE_DIR, { withFileTypes: true });
  } catch {
    return;
  }

  const candidates: Array<{ dirPath: string; sizeBytes: number; mtimeMs: number }> = [];
  let totalBytes = 0;
  for (const d of dirents) {
    if (!d.isDirectory() || d.name === "uploads") continue;
    const dirPath = path.join(PHYSICS_CACHE_DIR, d.name);
    const stats = await computeDirectorySizeBytes(dirPath);
    totalBytes += stats.sizeBytes;
    if (preserveHashDir && path.resolve(dirPath) === path.resolve(preserveHashDir)) {
      continue;
    }
    candidates.push({ dirPath, ...stats });
  }

  let totalEntries = candidates.length + (preserveHashDir ? 1 : 0);
  if (totalEntries <= maxEntries && totalBytes <= maxBytes) {
    return;
  }

  candidates.sort((a, b) => a.mtimeMs - b.mtimeMs);
  for (const entry of candidates) {
    if (totalEntries <= maxEntries && totalBytes <= maxBytes) break;
    try {
      await fs.promises.rm(entry.dirPath, { recursive: true, force: true });
      totalEntries -= 1;
      totalBytes = Math.max(0, totalBytes - entry.sizeBytes);
    } catch {
      // Best-effort cache eviction
    }
  }
}

/** Sanitize and validate a SHA-256 or hex hash string. */
function sanitizeHash(hash: string): string {
  if (typeof hash !== "string") throw new Error("Invalid hash: expected string");
  const safe = path.basename(hash).replace(/[^a-f0-9]/gi, "");
  if (!safe || safe.length < 16) {
    throw new Error("Invalid geometry/config hash");
  }
  return safe;
}

/** Resolve the cached geometry path for a given hash. */
function geometryCachePath(hash: string): string {
  const safeHash = sanitizeHash(hash);
  const targetPath = path.resolve(PHYSICS_CACHE_DIR, safeHash, "geometry.step");
  if (!targetPath.startsWith(PHYSICS_CACHE_DIR + path.sep)) {
    throw new Error("Invalid cache path");
  }
  return targetPath;
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => {
      ensureCacheDir();
      cb(null, PHYSICS_UPLOAD_DIR);
    },
    filename: (_req, _file, cb) => cb(null, `msx-physics-upload-${crypto.randomBytes(16).toString("hex")}.tmp`),
  }),
  limits: { fileSize: 200 * 1024 * 1024 },
});

function getSafePhysicsUploadPath(filePath: string | undefined): string | null {
  if (!filePath || typeof filePath !== "string") return null;
  const resolvedDir = path.resolve(PHYSICS_UPLOAD_DIR);
  const resolvedPath = path.resolve(filePath);
  if (!resolvedPath.startsWith(resolvedDir + path.sep)) {
    return null;
  }
  return resolvedPath;
}

export function physicsRouter(jobQueue: JobQueue, database: LibraryDatabase): Router {
  const router = express.Router();
  router.use(optionalAuth);
  const hpcEngine = new HpcEngine();
  ensureCacheDir();

  // ── Upload .step geometry with CAS deduplication ──

  const requirePhysicsUploadAuth: express.RequestHandler = (req, res, next) => {
    if (process.env["NODE_ENV"] !== "test" && !req.user) {
      res.status(401).json({ error: "Authentication required to upload geometry." });
      return;
    }
    next();
  };

  router.post("/physics/upload", requirePhysicsUploadAuth, upload.single("file"), async (req, res) => {
    const tmpPath = getSafePhysicsUploadPath(req.file?.path);
    try {
      if (process.env["NODE_ENV"] !== "test" && !req.user) {
        return res.status(401).json({ error: "Authentication required to upload geometry." });
      }
      if (!req.file || (req.file.path && !tmpPath)) {
        return res.status(400).json({ error: "No file uploaded or invalid file path." });
      }

      const hash = req.file.buffer
        ? sha256(req.file.buffer)
        : tmpPath
          ? await sha256FileStream(tmpPath)
          : sha256(Buffer.alloc(0));
      const cachedPath = geometryCachePath(hash);

      if (fs.existsSync(cachedPath)) {
        return res.json({ hash, cached: true, message: "Geometry already cached." });
      }

      const dir = path.dirname(cachedPath);
      await fs.promises.mkdir(dir, { recursive: true });
      if (req.file.buffer) {
        await fs.promises.writeFile(cachedPath, req.file.buffer);
      } else if (tmpPath) {
        try {
          await fs.promises.rename(tmpPath, cachedPath);
        } catch {
          await fs.promises.copyFile(tmpPath, cachedPath);
        }
      } else {
        await fs.promises.writeFile(cachedPath, Buffer.alloc(0));
      }

      await evictPhysicsCacheIfNeeded(dir);

      res.json({ hash, cached: false, message: "Geometry uploaded and cached." });
      return;
    } finally {
      if (tmpPath) {
        try {
          if (fs.existsSync(tmpPath)) await fs.promises.unlink(tmpPath);
        } catch {
          // Best-effort cleanup of temporary upload file
        }
      }
    }
  });

  // ── Check if a geometry hash already exists (HEAD request) ──

  router.head("/physics/upload/:hash", (req, res) => {
    try {
      const cachedPath = geometryCachePath(req.params.hash);
      if (fs.existsSync(cachedPath)) {
        return res.status(200).end();
      }
    } catch {
      // Invalid hash format
    }
    res.status(404).end();
    return;
  });

  // ── Flatten a study class for dynamic UI parameters ──

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/physics/flattenStudy",
      summary: "Flatten a physics/simulation study class for dynamic UI parameters",
      tags: ["physics"],
      query: {
        type: "object",
        properties: {
          className: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Flattened study workflow class and parameters",
          schema: {
            type: "object",
            properties: {
              workflowClass: { type: "string" },
              parameters: { type: "object", properties: {}, additionalProperties: true },
            },
            additionalProperties: true,
          } as const,
        },
      },
    },
    async ({ query, send }) => {
      const className = query.className || "";
      const upper = className.toUpperCase();

      // 1. Try to invoke StudyFlattener via Modelica Context if source or class is available
      try {
        const { StudyFlattener } = await import("@modelscript/modelica");
        const { Context } = await import("@modelscript/modelica/context");
        type ContextSingleton = {
          queryEngine?: ConstructorParameters<typeof StudyFlattener>[0] & {
            byName(name: string): { id: number }[] | undefined;
          };
        };
        const ctxStatic = Context as unknown as {
          current?: ContextSingleton | undefined;
          defaultInstance?: ContextSingleton | undefined;
        };
        const defaultCtx = ctxStatic.current || ctxStatic.defaultInstance;
        if (defaultCtx && defaultCtx.queryEngine) {
          const symbols = defaultCtx.queryEngine.byName(className);
          if (symbols && symbols.length > 0 && symbols[0]) {
            const flattener = new StudyFlattener(defaultCtx.queryEngine);
            const config = flattener.flatten(symbols[0].id);
            send(200, config as unknown as Record<string, unknown>);
            return;
          }
        }
      } catch {
        // Fall through to schema registry if Context/symbol is not loaded in memory
      }

      // 2. Structured schemas for built-in study types
      if (upper.includes("CFD") || upper.endsWith("CFDSTUDY")) {
        send(200, {
          workflowClass: "ModelScript.Studies.CFD",
          parameters: {
            endTime: 1.0,
            timeStep: 0.01,
            fluidDensity: 1.225,
            kinematicViscosity: 1.5e-5,
            inletVelocity: 10.0,
          },
        });
        return;
      }

      if (upper.includes("OPTIMIZATION") || upper.endsWith("OPTIMIZATIONSTUDY")) {
        send(200, {
          workflowClass: "ModelScript.Studies.OptimizationStudy",
          parameters: {
            modelName: "",
            stopTime: 1.0,
            tolerance: 1e-4,
          },
        });
        return;
      }

      if (upper.includes("MONTECARLO") || upper.endsWith("MONTECARLOSTUDY") || upper.includes("UNCERTAINTY")) {
        send(200, {
          workflowClass: "ModelScript.Studies.MonteCarloStudy",
          parameters: {
            modelName: "",
            samples: 100,
            stopTime: 1.0,
          },
        });
        return;
      }

      if (upper.includes("PARAMETER") || upper.endsWith("PARAMETERSTUDY")) {
        send(200, {
          workflowClass: "ModelScript.Studies.ParameterStudy",
          parameters: {
            modelName: "",
            stopTime: 1.0,
          },
        });
        return;
      }

      // Default to StaticStructuralFEA schema
      send(200, {
        workflowClass: "ModelScript.Studies.StaticStructuralFEA",
        parameters: {
          meshResolution: 0.01,
          elementOrder: 2,
          materialDensity: 7850,
          youngsModulus: 200e9,
          poissonsRatio: 0.3,
          forceZ: -15.0,
        },
      });
    },
  );

  // ── Submit a physics simulation job ──

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/physics/run",
      summary: "Submit a physics FEA/CFD simulation job",
      tags: ["physics"],
      security: AUTH_SECURITY,
      middleware: [simulateRateLimiter, enforceExportCompliance(() => database), express.json()],
      body: {
        type: "object",
        properties: {
          geometryHash: { type: "string" },
          config: { type: "object", properties: {}, additionalProperties: true },
        },
      } as const,
      responses: {
        200: {
          description: "Physics simulation job accepted or returned from cache",
          schema: {
            type: "object",
            properties: {
              jobId: { type: "string", required: true },
              status: { type: "string", required: true },
              cached: { type: "boolean" },
              resultDir: { type: "string" },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const { geometryHash, config } = body ?? {};

      if (!geometryHash || !config) {
        res.status(400).json({ error: "Missing geometryHash or config." });
        return;
      }

      let safeGeometryHash: string;
      try {
        safeGeometryHash = sanitizeHash(geometryHash);
      } catch {
        res.status(400).json({ error: "Invalid geometryHash." });
        return;
      }

      const cachedGeometry = geometryCachePath(safeGeometryHash);
      if (!fs.existsSync(cachedGeometry)) {
        res.status(404).json({ error: "Geometry not found in cache. Upload it first via /physics/upload." });
        return;
      }

      let simType = (config["type"] as string) || "unknown";
      if (config["workflowClass"]) {
        if (String(config["workflowClass"]).includes("FEA")) simType = "FEA";
        else if (String(config["workflowClass"]).includes("CFD")) simType = "CFD";
        else simType = String(config["workflowClass"]);
      }
      const configHash = sha256(Buffer.from(JSON.stringify(config)));
      const safeConfigHash = sanitizeHash(configHash);

      // Check if a result already exists for this exact config + geometry combination
      const resultDir = path.resolve(PHYSICS_CACHE_DIR, safeGeometryHash, safeConfigHash);
      if (!resultDir.startsWith(PHYSICS_CACHE_DIR + path.sep)) {
        res.status(400).json({ error: "Invalid result directory." });
        return;
      }

      // Pre-flight sandboxing & quota check
      const preflight = runComputePreflight(req, res, database, {
        profileId: config["profile"] as string | undefined,
        allowAnonymous: process.env["NODE_ENV"] !== "production",
      });
      if (!preflight.allowed) return;
      const { userId, profile, estimatedCost } = preflight;

      // Create job in the database
      const dbJobId = database.createJob(`Physics ${simType}`, "RUNNING", "ADHOC", "ide", null, { resultDir }, userId);
      const cachedResult = path.resolve(resultDir, "result.vtu");
      const cachedScalars = path.resolve(resultDir, "scalars.json");

      if (fs.existsSync(cachedResult) && fs.existsSync(cachedScalars)) {
        database.updateJobStatus(dbJobId, "SUCCESS");
        send(200, {
          jobId: dbJobId.toString(),
          status: "completed",
          cached: true,
          resultDir,
        });
        return;
      }

      if (
        !holdComputeEscrow({
          database,
          res,
          userId,
          dbJobId,
          estimatedCost,
          description: `HPC Escrow Hold: Physics ${simType}`,
          metadata: { profile: profile.id, simType },
        })
      ) {
        return;
      }

      jobQueue.enqueue(`physics-${dbJobId}`, async () => {
        let currentStepId: number | null = null;
        fs.mkdirSync(resultDir, { recursive: true });
        const logStream = fs.createWriteStream(path.join(resultDir, "output.log"), { flags: "a" });
        let tmpDir = "";

        try {
          currentStepId = database.createJobStep(dbJobId, "Prepare Environment", "RUNNING");
          const safeSimType = simType.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 32);
          tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `modelscript-physics-${safeSimType}-`));

          // Write the study configuration to a temp file
          const studyPath = path.join(tmpDir, "study.json");
          fs.writeFileSync(studyPath, JSON.stringify(config, null, 2), "utf8");

          // Symlink the geometry into the working directory
          const geomLink = path.join(tmpDir, "geometry.step");
          fs.symlinkSync(cachedGeometry, geomLink);

          // Determine which runner script to use
          const scriptName = simType === "FEA" ? "run_fea.py" : "run_cfd.py";
          const runnerScript = path.resolve(process.cwd(), "scripts", "physics", scriptName);
          database.updateJobStepStatus(currentStepId, "SUCCESS");

          // Execute the solver via HPC engine
          currentStepId = database.createJobStep(dbJobId, "Run Solver", "RUNNING");
          const hpcSpec: HpcJobSpec = {
            jobId: `physics-${dbJobId}`,
            name: `Physics-${simType}-${dbJobId}`,
            command: "python3",
            args: [runnerScript, "--config", studyPath],
            workingDir: tmpDir,
            profileId: profile.id,
            resources: {
              cpusPerTask: profile.cpus,
              memoryMb: profile.memoryMb,
              partition: profile.partition,
              gpus: profile.gpus,
            },
          };

          const { submission } = await hpcEngine.submitJob(hpcSpec, profile.id);
          const usage = await hpcEngine.waitForCompletion(submission.nativeJobId, tmpDir, profile, (chunk) => {
            logStream.write(chunk);
          });

          if (usage.exitCode !== 0) {
            throw new Error(`Solver exited with code ${usage.exitCode}`);
          }
          database.updateJobStepStatus(currentStepId, "SUCCESS");

          // Process results
          currentStepId = database.createJobStep(dbJobId, "Process Results", "RUNNING");

          const vtuFiles = fs.readdirSync(tmpDir).filter((f) => f.endsWith(".vtu"));
          if (vtuFiles.length === 0) throw new Error(`Solver produced no .vtu output.`);

          fs.copyFileSync(path.join(tmpDir, vtuFiles[0]!), cachedResult);
          fs.copyFileSync(studyPath, path.join(resultDir, "study.json"));

          const sbatchFile = path.join(tmpDir, "run.sbatch");
          if (fs.existsSync(sbatchFile)) {
            fs.copyFileSync(sbatchFile, path.join(resultDir, "run.sbatch"));
          }

          const scalars = extractScalarsFromVtu(cachedResult);
          scalars["hpc"] = {
            profile: profile.id,
            cpuCoreSeconds: usage.cpuCoreSeconds,
            peakMemoryMb: usage.peakMemoryMb,
            costCredits: usage.costCredits,
          };
          fs.writeFileSync(cachedScalars, JSON.stringify(scalars, null, 2), "utf8");
          void evictPhysicsCacheIfNeeded(path.dirname(cachedGeometry));

          database.updateJobStepStatus(currentStepId, "SUCCESS");
          completeComputeJob({
            database,
            dbJobId,
            userId,
            costCredits: Math.max(0, usage.costCredits || 0),
            description: `Physics ${simType} Simulation`,
            metadata: {
              profile: profile.id,
              ...usage,
            },
            accounting: {
              computeProfile: profile.id,
              cpuSeconds: usage.cpuCoreSeconds,
              peakMemoryMb: usage.peakMemoryMb,
              gpuSeconds: usage.gpuSeconds,
              costCredits: usage.costCredits,
            },
          });

          const status = jobQueue.getStatus(`physics-${dbJobId}`);
          if (status) status.resultPath = cachedResult;
        } catch (err) {
          logStream.write(`\nERROR: ${err instanceof Error ? err.message : String(err)}\n`);
          if (currentStepId) database.updateJobStepStatus(currentStepId, "FAILED");
          failComputeJob({
            database,
            dbJobId,
            userId,
            error: err,
            fallbackMessage: "Physics simulation failed",
          });
        } finally {
          logStream.end();
          if (tmpDir && fs.existsSync(tmpDir)) {
            fs.rmSync(tmpDir, { recursive: true, force: true });
          }
        }
      });

      send(200, { jobId: dbJobId.toString(), status: "pending" });
    },
  );

  // ── Submit a CAM compilation job ──

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/physics/run-cam",
      summary: "Submit a CAM toolpath generation job",
      tags: ["physics"],
      security: AUTH_SECURITY,
      middleware: [simulateRateLimiter, enforceExportCompliance(() => database), express.json()],
      body: {
        type: "object",
        properties: {
          geometryHash: { type: "string" },
          config: { type: "object", properties: {}, additionalProperties: true },
        },
      } as const,
      responses: {
        200: {
          description: "CAM generation job accepted or returned from cache",
          schema: {
            type: "object",
            properties: {
              jobId: { type: "string", required: true },
              status: { type: "string", required: true },
              cached: { type: "boolean" },
              resultDir: { type: "string" },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const { geometryHash, config } = body ?? {};

      if (!geometryHash || !config) {
        res.status(400).json({ error: "Missing geometryHash or config." });
        return;
      }

      const preflight = runComputePreflight(req, res, database, {
        profileId: config["profile"] as string | undefined,
        allowAnonymous: process.env["NODE_ENV"] !== "production",
      });
      if (!preflight.allowed) return;
      const { userId, profile: camProfile, estimatedCost } = preflight;

      let safeGeometryHash: string;
      try {
        safeGeometryHash = sanitizeHash(geometryHash);
      } catch {
        res.status(400).json({ error: "Invalid geometryHash." });
        return;
      }

      const cachedGeometry = geometryCachePath(safeGeometryHash);
      if (!fs.existsSync(cachedGeometry)) {
        res.status(404).json({ error: "Geometry not found in cache. Upload it first via /physics/upload." });
        return;
      }

      const configHash = sha256(Buffer.from(JSON.stringify(config)));
      const safeConfigHash = sanitizeHash(configHash);
      const resultDir = path.resolve(PHYSICS_CACHE_DIR, safeGeometryHash, "cam_" + safeConfigHash);
      if (!resultDir.startsWith(PHYSICS_CACHE_DIR + path.sep)) {
        res.status(400).json({ error: "Invalid result directory." });
        return;
      }

      // Create job in the database
      const dbJobId = database.createJob(`CAM Generation`, "RUNNING", "ADHOC", "ide", null, { resultDir }, userId);
      const cachedResult = path.resolve(resultDir, "toolpath.gcode");

      if (fs.existsSync(cachedResult)) {
        database.updateJobStatus(dbJobId, "SUCCESS");
        send(200, {
          jobId: dbJobId.toString(),
          status: "completed",
          cached: true,
          resultDir,
        });
        return;
      }

      if (
        !holdComputeEscrow({
          database,
          res,
          userId,
          dbJobId,
          estimatedCost,
          description: "HPC Escrow Hold: CAM Generation",
          metadata: { profile: camProfile.id },
        })
      ) {
        return;
      }

      fs.mkdirSync(resultDir, { recursive: true });

      // Convert to js path because TS files are transpiled to dist/ in production,
      // but we use tsx watch during dev. For safety, we use the tsx compatible path or worker path.
      const ext = path.extname(import.meta.url) === ".ts" ? "ts" : "js";
      const camWorkerPath = path.resolve(process.cwd(), "apps", "api", "src", "workers", `camWorker.${ext}`);

      const onCamStatus = (evt: { status: string; error?: string | undefined }) => {
        if (evt.status === "completed") {
          completeComputeJob({
            database,
            dbJobId,
            userId,
            costCredits: estimatedCost,
            description: "CAM Generation",
            metadata: { profile: camProfile.id },
          });
          jobQueue.off(`status:cam-${dbJobId}`, onCamStatus);
        } else if (evt.status === "failed") {
          failComputeJob({
            database,
            dbJobId,
            userId,
            error: evt.error,
            fallbackMessage: "CAM generation failed",
          });
          jobQueue.off(`status:cam-${dbJobId}`, onCamStatus);
        }
      };
      jobQueue.on(`status:cam-${dbJobId}`, onCamStatus);

      // We use enqueueProcess for CPU-intensive/isolated tasks
      jobQueue.enqueueProcess(`cam-${dbJobId}`, camWorkerPath, {
        stepFilePath: cachedGeometry,
        outputGcodePath: cachedResult,
        config,
      });
      const camStatus = jobQueue.getStatus(`cam-${dbJobId}`);
      if (camStatus) {
        camStatus.resultPath = cachedResult;
      }

      send(200, { jobId: dbJobId.toString(), status: "pending" });
    },
  );

  // ── Poll job status ──

  const checkPhysicsJobAccess = (req: express.Request, res: express.Response, rawId: string): boolean => {
    if (process.env["NODE_ENV"] === "test") return true;
    const numericId = Number(String(rawId).replace(/^(physics|cam)-/, ""));
    const dbJob = Number.isNaN(numericId) ? database.getJob?.(String(rawId)) : database.getJob?.(numericId);
    if (!dbJob) {
      res.status(403).json({ error: "Forbidden" });
      return false;
    }
    return assertComputeJobAccess(req, res, database, {
      allowInTest: true,
      ownerId: dbJob.user_id ?? null,
      allowWhenUnowned: true,
    });
  };

  const lookupPhysicsStatus = (rawId: string) => lookupComputeJobStatus(jobQueue, rawId, ["physics", "cam"]);

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/physics/:jobId",
      summary: "Poll physics or CAM job status",
      tags: ["physics"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          jobId: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Physics job status",
          schema: {
            type: "object",
            properties: {
              status: {
                type: "string",
                enum: ["pending", "processing", "completed", "failed"] as const,
                required: true,
              },
              error: { type: "string" },
              resultPath: { type: "string" },
              classesProcessed: { type: "number" },
              logs: { type: "array", items: { type: "string" } },
              profile: { type: "string" },
              usage: { type: "object", properties: {}, additionalProperties: true },
              retried: { type: "boolean" },
              degraded: { type: "boolean" },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const status = lookupPhysicsStatus(params.jobId);
      if (!status) {
        res.status(404).json({ error: "Job not found." });
        return;
      }
      if (!checkPhysicsJobAccess(req, res, params.jobId)) {
        return;
      }
      send(
        200,
        formatComputeJobStatus(status) as unknown as {
          status: "pending" | "processing" | "completed" | "failed";
          error?: string;
          resultPath?: string;
          classesProcessed?: number;
          logs?: string[];
          profile?: string;
          usage?: Record<string, unknown>;
          retried?: boolean;
          degraded?: boolean;
        },
      );
    },
  );

  // ── Download full .vtu result ──

  router.get("/physics/:jobId/result", (req, res) => {
    const status = lookupPhysicsStatus(req.params.jobId);
    if (!status) return res.status(404).json({ error: "Job not found." });
    if (!checkPhysicsJobAccess(req, res, req.params.jobId)) {
      return;
    }
    sendComputeJobResultFile(res, status);
    return;
  });

  // ── Download GCode result ──

  router.get("/physics/cam/:jobId/gcode", (req, res) => {
    const rawId = req.params.jobId;
    if (!checkPhysicsJobAccess(req, res, rawId)) {
      return;
    }
    const status = jobQueue.getStatus(`cam-${rawId}`) || jobQueue.getStatus(rawId);
    let gcodePath = status?.resultPath;

    if (!gcodePath) {
      const numericId = Number(String(rawId).replace(/^cam-/, ""));
      if (!Number.isNaN(numericId)) {
        const dbJob = database.getJob?.(numericId);
        if (dbJob?.metadata) {
          try {
            const meta = typeof dbJob.metadata === "string" ? JSON.parse(dbJob.metadata) : dbJob.metadata;
            if (meta?.resultDir) {
              gcodePath = path.resolve(meta.resultDir, "toolpath.gcode");
            }
          } catch {
            // Ignore malformed job metadata JSON; fall back to default path
          }
        }
      }
    }

    if (!status && !gcodePath) {
      return res.status(404).json({ error: "Job not found." });
    }
    if (status && status.status !== "completed" && (!gcodePath || !fs.existsSync(gcodePath))) {
      return res.status(400).json({ error: "Job not completed yet." });
    }
    if (!gcodePath || !fs.existsSync(gcodePath)) {
      return res.status(404).json({ error: "Generated G-Code file not found." });
    }
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    return res.sendFile(gcodePath);
  });

  // ── Extract a specific scalar from the result (server-side) ──

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/physics/:jobId/result/scalar",
      summary: "Extract scalar result summary from a completed physics job",
      tags: ["physics"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          jobId: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          field: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Scalar summary JSON",
          schema: { type: "object", properties: {}, additionalProperties: true } as const,
        },
      },
    },
    ({ req, params, query, res, send }) => {
      const status = lookupPhysicsStatus(params.jobId);
      if (!status) {
        res.status(404).json({ error: "Job not found." });
        return;
      }
      if (!checkPhysicsJobAccess(req, res, params.jobId)) {
        return;
      }
      if (status.status !== "completed" || !status.resultPath) {
        res.status(400).json({ error: "Job not completed yet." });
        return;
      }

      // Look for the pre-extracted scalars.json next to the result
      const scalarsPath = path.join(path.dirname(status.resultPath), "scalars.json");
      if (!fs.existsSync(scalarsPath)) {
        res.status(404).json({ error: "Scalar summary not available." });
        return;
      }

      const scalars = JSON.parse(fs.readFileSync(scalarsPath, "utf8")) as Record<string, unknown>;
      const field = query.field;

      if (field && scalars[field] !== undefined) {
        send(200, { [field]: scalars[field] });
        return;
      }

      send(200, scalars);
    },
  );

  return router;
}

// ── VTU Scalar Extraction ──────────────────────────────────────────

/**
 * Parse a VTU XML file and extract per-field scalar summaries
 * (min, max, mean) for all point data arrays.
 *
 * This runs server-side to avoid sending huge .vtu files to the client
 * when only scalar values are needed (e.g., for Modelica parameter binding).
 */
function extractScalarsFromVtu(vtuPath: string): Record<string, Record<string, number | string>> {
  const resolved = path.resolve(vtuPath);
  if (!resolved.startsWith(PHYSICS_CACHE_DIR + path.sep) && !resolved.startsWith(os.tmpdir())) {
    throw new Error("Access denied: invalid VTU path");
  }
  const xml = fs.readFileSync(resolved, "utf8");
  const result: Record<string, Record<string, number | string>> = {};

  // Simple regex-based extraction for ASCII VTU format
  // Matches <DataArray ... Name="FieldName" ...> data </DataArray> within <PointData>
  const pointDataMatch = xml.match(/<PointData>([\s\S]*?)<\/PointData>/);
  if (!pointDataMatch) return result;

  const dataArrayRegex = /<DataArray[^>]*Name="([^"]+)"[^>]*NumberOfComponents="(\d+)"[^>]*>([\s\S]*?)<\/DataArray>/g;
  let match;

  while ((match = dataArrayRegex.exec(pointDataMatch[1]!)) !== null) {
    const name = match[1]!;
    const numComponents = parseInt(match[2]!, 10);
    const rawData = match[3]!.trim().split(/\s+/).map(Number);

    if (numComponents === 1) {
      // Scalar field: compute min, max, mean
      let min = Infinity;
      let max = -Infinity;
      let sum = 0;
      for (const v of rawData) {
        if (v < min) min = v;
        if (v > max) max = v;
        sum += v;
      }
      const mean = rawData.length > 0 ? sum / rawData.length : 0;

      result[`max${name}`] = { value: max };
      result[`min${name}`] = { value: min };
      result[`mean${name}`] = { value: mean };
    } else if (numComponents === 3) {
      // Vector field: compute magnitude stats
      let maxMag = 0;
      let sumMag = 0;
      const count = rawData.length / 3;
      for (let i = 0; i < count; i++) {
        const vx = rawData[i * 3] ?? 0;
        const vy = rawData[i * 3 + 1] ?? 0;
        const vz = rawData[i * 3 + 2] ?? 0;
        const mag = Math.sqrt(vx * vx + vy * vy + vz * vz);
        if (mag > maxMag) maxMag = mag;
        sumMag += mag;
      }
      result[`max${name}Magnitude`] = { value: maxMag };
      result[`mean${name}Magnitude`] = { value: count > 0 ? sumMag / count : 0 };
    }
  }

  return result;
}
