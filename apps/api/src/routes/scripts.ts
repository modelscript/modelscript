// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Router } from "express";
import type { LibraryDatabase } from "../database.js";
import { createExecutionAndStreamingRouter } from "./scripts/execution-and-streaming.js";
import { createTemplatesAndSynthesisRouter } from "./scripts/templates-and-synthesis.js";

/**
 * Coordinates all `/api/v1/scripts` study template, synthesis, execution, and streaming routes.
 *
 * Route precedence: `templates-and-synthesis` MUST be mounted before `execution-and-streaming`
 * so static paths (`/templates`, `/linked`, `/compatible-models`, `/inspect-model`, `/synthesize`)
 * match before `GET /:id`.
 */
export function scriptsRouter(db: LibraryDatabase): Router {
  const router = express.Router();

  router.use(createTemplatesAndSynthesisRouter(db));
  router.use(createExecutionAndStreamingRouter(db));

  return router;
}
