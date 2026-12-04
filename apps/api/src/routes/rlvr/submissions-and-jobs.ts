// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLVR trace submission, sealed evaluation, certificate signing/verification,
 * and async evaluation job routes.
 */

import { MANIFEST_FILENAME } from "@modelscript/runtime";
import express from "express";
import crypto from "node:crypto";
import { requireAuth } from "../../middleware/auth-middleware.js";
import { simulateRateLimiter } from "../../middleware/rate-limiter.js";
import type {
  RlvrCertificatePayloadData,
  RlvrEvalJob,
  RlvrEvalJobResult,
  RlvrEvalJobStatus,
  RlvrLeaderboardEntry,
  RlvrVerificationCertificate,
} from "../../services/rlvr-store.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { buildSignedCertificate, isRecord, parseCertificatePayload } from "./rlvr-certificates.js";
import {
  extractStlMargin,
  extractSubmissionFiles,
  findEnvById,
  isSafeSubmissionPath,
  sanitizeDiagnosticsForPublic,
  sanitizeErrorMessage,
  sanitizePublicValue,
  type RlvrRouterContext,
} from "./rlvr-verifiers.js";

function sendSubmissionError(res: express.Response, err: unknown): void {
  const status = typeof (err as { status?: number })?.status === "number" ? (err as { status: number }).status : 500;
  const message = err instanceof Error ? err.message : String(err);
  res.status(status).json({ error: message });
}

const evalJobOwners = new Map<string, number>();

function isAdminUser(req: express.Request): boolean {
  const user = req.user;
  return Boolean(user && (user.role === "admin" || user.accountType === "admin" || user.account_type === "admin"));
}

function recordEvalJobOwner(jobId: string, userId: number): void {
  if (evalJobOwners.size >= 10_000) {
    const oldest = evalJobOwners.keys().next().value;
    if (oldest !== undefined) evalJobOwners.delete(oldest);
  }
  evalJobOwners.set(jobId, userId);
}

/**
 * Creates the Express sub-router for RLVR trace submissions, sealed server-side
 * evaluation, Ed25519 public-key/certificate verification, and async eval jobs.
 */
export function createSubmissionsAndJobsRouter(ctx: RlvrRouterContext): express.Router {
  const router = express.Router();
  let evalJobQueue: Promise<void> = Promise.resolve();

  // 3. POST /api/v1/rlvr/submit-trace
  router.post("/submit-trace", requireAuth, simulateRateLimiter, async (req, res) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const envId = typeof body["envId"] === "string" ? body["envId"].trim() : "";
      const modelId = typeof body["modelId"] === "string" ? body["modelId"].trim() : "";
      const seedRaw = body["seed"];
      const turnsRaw = body["turns"];
      const submission = body["submission"];

      if (!envId) {
        res.status(400).json({ error: "Missing required field 'envId'." });
        return;
      }
      if (!modelId) {
        res.status(400).json({ error: "Missing required field 'modelId'." });
        return;
      }
      if (seedRaw !== undefined && (typeof seedRaw !== "number" || !Number.isFinite(seedRaw))) {
        res.status(400).json({ error: "Field 'seed' must be a finite number." });
        return;
      }
      if (turnsRaw !== undefined && (typeof turnsRaw !== "number" || !Number.isFinite(turnsRaw) || turnsRaw < 0)) {
        res.status(400).json({ error: "Field 'turns' must be a non-negative number." });
        return;
      }

      const seed = seedRaw !== undefined ? Math.trunc(seedRaw) : 101;
      const turns = turnsRaw !== undefined ? Math.trunc(turnsRaw) : 1;

      const envs = await ctx.getEnvironments();
      const env = findEnvById(envs, envId);
      if (!env) {
        res.status(404).json({ error: `RLVR environment not found: ${envId}` });
        return;
      }

      const { submissionFiles, verification } = await ctx.evaluateAgainstEnv(env, seed, submission);
      const certRecord = buildSignedCertificate(ctx.signer, {
        envId: env.envId,
        modelId,
        seed,
        manifestSha256: env.report.manifestSha256,
        submissionFiles,
        hardPass: verification.hardPass,
        reward: verification.reward,
        gateResults: verification.gateResults,
      });

      const entry: RlvrLeaderboardEntry = {
        envId: env.envId,
        modelId,
        seed,
        turns,
        reward: verification.reward,
        hardPass: verification.hardPass,
        certified: true,
        certificate: certRecord.certificate,
        timestampMs: certRecord.certificate.timestampMs,
      };
      ctx.recordCertifiedLeaderboardEntry(entry, certRecord);

      const sanitizedGates = verification.gateResults.map((g) => ({
        gateId: g.gateId,
        gate: g.gate,
        kind: g.kind,
        passed: g.passed,
        score: g.score,
        weight: g.weight,
        elapsedMs: g.elapsedMs,
        diagnostics: sanitizeDiagnosticsForPublic(g.diagnostics),
      }));

      res.json({
        certified: true,
        reward: verification.reward,
        hardPass: verification.hardPass,
        gates: sanitizedGates,
        certificate: certRecord.certificate,
      });
    } catch (err: unknown) {
      sendSubmissionError(res, err);
    }
  });

  // 4. POST /api/v1/rlvr/sealed-submit
  router.post("/sealed-submit", requireAuth, simulateRateLimiter, async (req, res) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const envId = typeof body["envId"] === "string" ? body["envId"].trim() : "";
      const modelId =
        typeof body["modelId"] === "string" && body["modelId"].trim() ? body["modelId"].trim() : "sealed-anonymous";
      const seedRaw = body["seed"];
      const submission = body["submission"];

      if (!envId) {
        res.status(400).json({ error: "Missing required field 'envId'." });
        return;
      }
      if (seedRaw !== undefined && (typeof seedRaw !== "number" || !Number.isFinite(seedRaw))) {
        res.status(400).json({ error: "Field 'seed' must be a finite number." });
        return;
      }

      const seed = seedRaw !== undefined ? Math.trunc(seedRaw) : 101;

      const envs = await ctx.getEnvironments();
      const env = findEnvById(envs, envId);
      if (!env) {
        res.status(404).json({ error: `RLVR environment not found: ${envId}` });
        return;
      }

      if (!env.report.sealedEval) {
        res.status(400).json({ error: `Environment '${env.envId}' does not have sealedEval enabled.` });
        return;
      }

      const { submissionFiles, verification } = await ctx.evaluateAgainstEnv(env, seed, submission);
      const certRecord = buildSignedCertificate(ctx.signer, {
        envId: env.envId,
        modelId,
        seed,
        manifestSha256: env.report.manifestSha256,
        submissionFiles,
        hardPass: verification.hardPass,
        reward: verification.reward,
        gateResults: verification.gateResults,
      });
      ctx.hubStore.recordCertificate(certRecord);

      const failedGate =
        verification.fastFailedAtGate ?? verification.gateResults.find((g) => !g.passed)?.gateId ?? null;
      const stlMargin = extractStlMargin(verification.gateResults);

      // Strictly return ONLY the sealed verdict fields (never expose harness/ or rubric)
      res.json({
        passed: verification.hardPass,
        reward: verification.reward,
        hardPass: verification.hardPass,
        failedGate,
        stlMargin,
        certificate: certRecord.certificate,
      });
    } catch (err: unknown) {
      sendSubmissionError(res, err);
    }
  });

  // 5. GET /api/v1/rlvr/public-key
  router.get("/public-key", (_req, res) => {
    res.json({
      keyId: ctx.signer.keyId,
      algorithm: "Ed25519",
      publicKeyPem: ctx.signer.publicKeyPem,
    });
  });

  // 6. POST /api/v1/rlvr/verify-certificate
  router.post("/verify-certificate", (req, res) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const certificateIdParam = typeof body["certificateId"] === "string" ? body["certificateId"].trim() : "";
      const certParam = isRecord(body["certificate"])
        ? (body["certificate"] as Partial<RlvrVerificationCertificate>)
        : undefined;
      const payloadParam = isRecord(body["payload"]) ? body["payload"] : undefined;
      const publicKeyPemParam = typeof body["publicKeyPem"] === "string" ? body["publicKeyPem"] : undefined;

      if (!certificateIdParam && !certParam) {
        res.status(400).json({ valid: false, error: "Missing 'certificateId' or 'certificate'." });
        return;
      }

      const lookupId =
        typeof certParam?.certificateId === "string" && certParam.certificateId.trim().length > 0
          ? certParam.certificateId.trim()
          : certificateIdParam;
      const stored = lookupId ? ctx.hubStore.getCertificate(lookupId) : undefined;

      let effectiveCert: Partial<RlvrVerificationCertificate>;
      if (certParam) {
        effectiveCert = certParam;
      } else {
        if (!stored) {
          res.status(404).json({
            valid: false,
            certificateId: certificateIdParam,
            reason: `Certificate not found: ${certificateIdParam}`,
          });
          return;
        }
        effectiveCert = stored.certificate;
      }

      let effectivePayload: RlvrCertificatePayloadData | null = null;
      if (payloadParam) {
        effectivePayload = parseCertificatePayload(payloadParam, stored?.payload);
        if (!effectivePayload) {
          res.status(400).json({
            valid: false,
            error: "Incomplete 'payload' for certificate verification.",
          });
          return;
        }
      } else if (stored) {
        effectivePayload = stored.payload;
      } else {
        res.status(400).json({
          valid: false,
          error: "Missing 'payload' for certificate verification.",
        });
        return;
      }

      const effectivePublicKeyPem = publicKeyPemParam ?? stored?.publicKeyPem;
      const verifyResult = ctx.signer.verifyCertificateSignature(
        effectiveCert,
        effectivePayload,
        effectivePublicKeyPem,
      );

      res.json({
        valid: verifyResult.valid,
        ...(verifyResult.reason !== undefined ? { reason: verifyResult.reason } : {}),
        certificateId: effectiveCert.certificateId ?? effectivePayload.certificateId,
        keyId: effectiveCert.keyId ?? ctx.signer.keyId,
        algorithm: "Ed25519",
        payload: effectivePayload,
      });
    } catch (err: unknown) {
      console.error("[RlvrRouter] Certificate verify error:", err);
      res.status(500).json({ valid: false, error: publicErrorMessage(err, "Failed to verify RLVR certificate") });
    }
  });

  // 7. POST /api/v1/rlvr/eval-jobs
  router.post("/eval-jobs", requireAuth, simulateRateLimiter, async (req, res) => {
    try {
      const body = isRecord(req.body) ? req.body : {};
      const envId = typeof body["envId"] === "string" ? body["envId"].trim() : "";
      const modelId =
        typeof body["modelId"] === "string" && body["modelId"].trim().length > 0
          ? body["modelId"].trim()
          : "sealed-eval-anonymous";
      const seedRaw = body["seed"];
      const turnsRaw = body["turns"];
      const submission = body["submission"];

      if (!envId) {
        res.status(400).json({ error: "Missing required field 'envId'." });
        return;
      }
      if (seedRaw !== undefined && (typeof seedRaw !== "number" || !Number.isFinite(seedRaw))) {
        res.status(400).json({ error: "Field 'seed' must be a finite number." });
        return;
      }
      if (turnsRaw !== undefined && (typeof turnsRaw !== "number" || !Number.isFinite(turnsRaw) || turnsRaw < 0)) {
        res.status(400).json({ error: "Field 'turns' must be a non-negative number." });
        return;
      }

      const seed = seedRaw !== undefined ? Math.trunc(seedRaw) : 101;
      const turns = turnsRaw !== undefined ? Math.trunc(turnsRaw) : 1;

      const envs = await ctx.getEnvironments();
      const env = findEnvById(envs, envId);
      if (!env) {
        res.status(404).json({ error: `RLVR environment not found: ${envId}` });
        return;
      }

      if (!env.normalizedManifest || !env.workspaceFiles) {
        res
          .status(400)
          .json({ error: `Environment '${env.envId}' is card-only and cannot execute server-side evaluation.` });
        return;
      }

      const editablePaths = env.normalizedManifest.rlvr?.episode.editablePaths ?? [];
      const primaryFile =
        editablePaths[0] ??
        env.normalizedManifest.main ??
        Object.keys(env.workspaceFiles).find((f) => f !== MANIFEST_FILENAME) ??
        "Controller.mo";

      const preflightFiles = extractSubmissionFiles(submission, primaryFile);
      if (!preflightFiles) {
        res.status(400).json({ error: "Invalid or empty submission payload." });
        return;
      }
      for (const relPath of Object.keys(preflightFiles)) {
        if (!isSafeSubmissionPath(relPath)) {
          res.status(400).json({ error: `Submission path '${relPath}' is not editable.` });
          return;
        }
      }

      const now = Date.now();
      const jobId = `job_${crypto.randomBytes(12).toString("hex")}`;
      const job: RlvrEvalJob = {
        jobId,
        envId: env.envId,
        modelId,
        seed,
        turns,
        status: "queued",
        createdAtMs: now,
        updatedAtMs: now,
      };
      ctx.hubStore.enqueueEvalJob(job);
      recordEvalJobOwner(jobId, req.user!.id);

      const runAsyncJob = async (): Promise<void> => {
        ctx.hubStore.updateEvalJob(jobId, { status: "running", startedAtMs: Date.now() });
        try {
          const { submissionFiles, verification } = await ctx.evaluateAgainstEnv(env, seed, submission);
          const certRecord = buildSignedCertificate(ctx.signer, {
            envId: env.envId,
            modelId,
            seed,
            manifestSha256: env.report.manifestSha256,
            submissionFiles,
            hardPass: verification.hardPass,
            reward: verification.reward,
            gateResults: verification.gateResults,
          });

          const entry: RlvrLeaderboardEntry = {
            envId: env.envId,
            modelId,
            seed,
            turns,
            reward: verification.reward,
            hardPass: verification.hardPass,
            certified: true,
            certificate: certRecord.certificate,
            timestampMs: certRecord.certificate.timestampMs,
          };
          ctx.recordCertifiedLeaderboardEntry(entry, certRecord);

          const failedGate =
            verification.fastFailedAtGate ?? verification.gateResults.find((g) => !g.passed)?.gateId ?? null;
          const stlMargin = extractStlMargin(verification.gateResults);
          const sanitizedGates = verification.gateResults.map((g) => ({
            gateId: g.gateId,
            gate: g.gate,
            kind: g.kind,
            passed: g.passed,
            score: g.score,
            weight: g.weight,
            elapsedMs: g.elapsedMs,
            diagnostics: sanitizeDiagnosticsForPublic(g.diagnostics),
          }));

          const result: RlvrEvalJobResult = sanitizePublicValue({
            passed: verification.hardPass,
            hardPass: verification.hardPass,
            reward: verification.reward,
            failedGate,
            stlMargin,
            gates: sanitizedGates,
            certificate: certRecord.certificate,
          });

          ctx.hubStore.updateEvalJob(jobId, {
            status: "completed",
            completedAtMs: Date.now(),
            result,
          });
        } catch (err: unknown) {
          ctx.hubStore.updateEvalJob(jobId, {
            status: "failed",
            completedAtMs: Date.now(),
            error: sanitizeErrorMessage(err),
          });
        }
      };

      setImmediate(() => {
        evalJobQueue = evalJobQueue.then(() => runAsyncJob()).catch(() => undefined);
      });

      res.status(202).json(job);
    } catch (err: unknown) {
      sendSubmissionError(res, err);
    }
  });

  // 8. GET /api/v1/rlvr/eval-jobs/:jobId
  router.get("/eval-jobs/:jobId", requireAuth, (req, res) => {
    const jobId = String(req.params["jobId"] ?? "").trim();
    const job = ctx.hubStore.getEvalJob(jobId);
    if (!job) {
      res.status(404).json({ error: `Evaluation job not found: ${jobId}` });
      return;
    }
    const ownerId = evalJobOwners.get(jobId);
    if (!isAdminUser(req) && ownerId !== req.user!.id) {
      res.status(403).json({ error: "Forbidden: you do not have access to this evaluation job." });
      return;
    }
    res.json(sanitizePublicValue(job));
  });

  // 9. GET /api/v1/rlvr/eval-jobs
  router.get("/eval-jobs", requireAuth, (req, res) => {
    const envIdFilter = typeof req.query["envId"] === "string" ? req.query["envId"].trim() : undefined;
    const statusRaw = typeof req.query["status"] === "string" ? req.query["status"].trim() : undefined;
    const statusFilter: RlvrEvalJobStatus | undefined =
      statusRaw === "queued" || statusRaw === "running" || statusRaw === "completed" || statusRaw === "failed"
        ? statusRaw
        : undefined;
    const limitRaw = typeof req.query["limit"] === "string" ? Number(req.query["limit"]) : undefined;
    const limit =
      limitRaw !== undefined && Number.isFinite(limitRaw) && limitRaw >= 0 ? Math.trunc(limitRaw) : undefined;

    const isAdmin = isAdminUser(req);
    const allJobs = ctx.hubStore.listEvalJobs({
      ...(envIdFilter ? { envId: envIdFilter } : {}),
      ...(statusFilter ? { status: statusFilter } : {}),
    });
    let jobs = isAdmin ? allJobs : allJobs.filter((j) => evalJobOwners.get(j.jobId) === req.user!.id);
    if (limit !== undefined) {
      jobs = jobs.slice(0, limit);
    }
    res.json({
      jobs: sanitizePublicValue(jobs),
      total: jobs.length,
    });
  });

  return router;
}
