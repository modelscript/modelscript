// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Router } from "express";

import type { LibraryDatabase } from "../database.js";
import type { JobQueue } from "../jobs.js";
import type { LibraryStorage } from "../storage.js";
import { createBillingAndProfilesRouter } from "./cloud/billing-and-profiles.js";
import { createJobsAndDispatchRouter } from "./cloud/jobs-and-dispatch.js";

export {
  ALLOWED_CLOUD_DOMAINS,
  cancelActiveCloudJob,
  CLOUD_DOMAINS,
  enqueueRetriedCloudJob,
  getActiveCloudJob,
  type CloudDispatchPayload,
  type CloudDomain,
  type CloudJobRecord,
} from "./cloud/cloud-helpers.js";

/**
 * Coordinates all `/api/v1/hpc` and `/api/v1/cloud` sub-routers:
 * - Compute profile listing & wallet credit balance/quota inspection
 * - Unified HPC/cloud job dispatch, listing, status, lockfiles, logs, SSE events, results, cancel, and retry
 */
export function cloudRouter(storage: LibraryStorage, jobQueue: JobQueue, database?: LibraryDatabase): Router {
  const router = express.Router();

  router.use(createBillingAndProfilesRouter(database));
  router.use(createJobsAndDispatchRouter(storage, jobQueue, database));

  return router;
}
