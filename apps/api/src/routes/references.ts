// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../database.js";
import { createLibraryAndCollectionsRouter } from "./references/library-and-collections.js";
import { createS3SyncRouter } from "./references/s3-sync.js";
import { createSearchAndWorksRouter } from "./references/search-and-works.js";

export {
  buildAllCitationExports,
  buildAllCitationStyles,
  lookupLocalWork,
  mapDbRowToWork,
  resolveUrnToWork,
  type OpenAlexPartitionDbRow,
  type ReferenceLibraryDbRow,
  type ScholarlyWorkDbRow,
} from "./references/reference-helpers.js";

/**
 * Coordinates all scholarly reference, personal library, collection, and OpenAlex S3 sync routes.
 */
export function referencesRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  router.use(createSearchAndWorksRouter(database));
  router.use(createLibraryAndCollectionsRouter(database));
  router.use(createS3SyncRouter(database));

  return router;
}
