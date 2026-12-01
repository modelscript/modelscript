// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import { runPscadSimulateInWorker } from "../services/simulation/sim-worker-pool.js";
import { buildPscadExternalDefinitions, PSCAD_LIMITS } from "../services/simulation/sim-worker.js";
import { publicErrorMessage } from "../util/http-error.js";

const PSCAD_SIM_TIMEOUT_MS = Number(process.env["PSCAD_SIM_TIMEOUT_MS"]) || 30_000;

/**
 * REST routes for PSCAD `.pscx`/`.pslx` linting, EMT simulation, and IEEE 2800-2022 verification
 * used by ModelScript (`apps/web`).
 */
export function pscadRouter(): express.Router {
  const router = express.Router();

  const requirePscadAuth: express.RequestHandler = (req, res, next) => {
    if (process.env["NODE_ENV"] === "production" || process.env["STRICT_SIM_AUTH"] === "true") {
      const user = (req as express.Request & { user?: { id?: number | undefined } | undefined }).user;
      if (!user?.id) {
        res.status(401).json({ error: "Authentication required" });
        return;
      }
    }
    next();
  };

  // POST /api/v1/pscad/lint
  router.post("/lint", requirePscadAuth, async (req, res) => {
    try {
      const { documentText, sources } = req.body ?? {};
      if (typeof documentText !== "string" || documentText.length === 0) {
        res.status(400).json({ error: "Missing documentText" });
        return;
      }
      if (Buffer.byteLength(documentText, "utf8") > PSCAD_LIMITS.MAX_SOURCE_BYTES) {
        res.status(413).json({ error: `documentText exceeds maximum size of ${PSCAD_LIMITS.MAX_SOURCE_BYTES} bytes` });
        return;
      }
      const { parsePscx, lintPscx } = await import("@modelscript/pscad");
      const external = await buildPscadExternalDefinitions(sources);
      const project = parsePscx(documentText, external ? { external } : undefined);
      const diagnostics = lintPscx(project);
      res.json({ project: project.name, diagnostics });
    } catch (err: unknown) {
      console.error("[PSCAD] POST /lint error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to lint PSCAD project") });
    }
  });

  // POST /api/v1/pscad/simulate
  router.post("/simulate", requirePscadAuth, async (req, res) => {
    try {
      const {
        documentText,
        sources,
        durationSec: rawDurationSec,
        timeStepSec: rawTimeStepSec,
        verifyIeee2800,
        strict,
        faultSpec,
        exportOut,
        exportPsout,
      } = req.body ?? {};
      if (typeof documentText !== "string" || documentText.length === 0) {
        res.status(400).json({ error: "Missing documentText" });
        return;
      }
      if (Buffer.byteLength(documentText, "utf8") > PSCAD_LIMITS.MAX_SOURCE_BYTES) {
        res.status(413).json({ error: `documentText exceeds maximum size of ${PSCAD_LIMITS.MAX_SOURCE_BYTES} bytes` });
        return;
      }

      const workerResult = await runPscadSimulateInWorker(
        {
          documentText,
          sources,
          durationSec: rawDurationSec,
          timeStepSec: rawTimeStepSec,
          verifyIeee2800,
          strict,
          faultSpec,
          exportOut,
          exportPsout,
        },
        { timeoutMs: PSCAD_SIM_TIMEOUT_MS },
      );

      if (workerResult.status === "timed-out") {
        res.status(504).json({
          error: workerResult.error ?? `PSCAD EMT simulation timed out after ${PSCAD_SIM_TIMEOUT_MS}ms`,
        });
        return;
      }
      if (workerResult.status === "oom") {
        res.status(503).json({
          error: workerResult.error ?? "PSCAD EMT simulation exceeded worker memory limit",
        });
        return;
      }
      if (workerResult.status === "error" || !workerResult.result) {
        res.status(500).json({
          error: workerResult.error ?? "PSCAD EMT simulation failed in worker",
        });
        return;
      }

      res.status(workerResult.result.httpStatus).json(workerResult.result.body);
    } catch (err: unknown) {
      console.error("[PSCAD] POST /lint error:", err);
      res.status(500).json({ error: publicErrorMessage(err, "Failed to lint PSCAD project") });
    }
  });

  return router;
}
