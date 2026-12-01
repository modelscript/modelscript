// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Router } from "express";

import type { LibraryDatabase } from "../database.js";
import type { JobQueue } from "../jobs.js";
import { CaeSolverRunner } from "../services/cae-solver-runner.js";
import { CaeSweepOrchestrator } from "../services/cae-sweep-orchestrator.js";
import { CAE_CACHE_DIR, ensureCaeDir, getSharedCaeHpcEngine } from "./cae/cae-helpers.js";
import { createCaeJobsRouter } from "./cae/jobs.js";
import { createCaeSweepsRouter } from "./cae/sweeps.js";

/**
 * Coordinates all `/api/v1/cae` sub-routers:
 * - Single-job submission, CAS uploads, cluster status, SSE telemetry, logs, results, and retries
 * - Automated parametric Design of Experiments (DoE) sweeps, dataset extraction, and surrogate training
 */
export function caeRouter(jobQueue: JobQueue, database: LibraryDatabase): Router {
  const router = express.Router();
  const runner = new CaeSolverRunner(getSharedCaeHpcEngine());
  const sweepOrchestrator = new CaeSweepOrchestrator(runner, CAE_CACHE_DIR);

  ensureCaeDir();

  router.use(createCaeJobsRouter(jobQueue, database, runner));
  router.use(createCaeSweepsRouter(database, sweepOrchestrator));

  return router;
}
