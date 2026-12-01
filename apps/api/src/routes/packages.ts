// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";

import type { LibraryDatabase } from "../database.js";
import type { JobQueue } from "../jobs.js";
import type { LibraryStorage } from "../storage.js";
import { packagesAdminRouter } from "./packages-admin.js";
import { packagesComplianceRouter } from "./packages-compliance.js";
import { createCatalogAndMetadataRouter } from "./packages/catalog-and-metadata.js";
import { createClassesAndRenderingRouter } from "./packages/classes-and-rendering.js";
import { createIndexAndStatusRouter } from "./packages/index-and-status.js";
import { createReleaseArtifactsAndExportsRouter } from "./packages/release-artifacts-and-exports.js";

/**
 * Coordinates all `/api/v1/libraries` (packages) domain sub-routers:
 * 1. Catalog listing, package versions, download stats, version diff/compare, and dependents
 * 2. Package admin routes (mounted before `/:name/:version` so `/transfers/pending` & `/:name/collaborators` match first)
 * 3. Release metadata, source files, archive download, binary symbols, manifest lenses, and KPAR/AASX/OKH/DataPackage exports
 * 4. Compliance, supply-chain, SBOM, SLSA provenance, OSV audit, and deterministic lockfile routes
 * 5. Pre-computed LSP bundles, Salsa SQLite/binary indices, memo queries, and build status/SSE log streaming
 * 6. Class inspection, icon/diagram SVG rendering, extracted resources, and on-demand CAD mesh tessellation
 */
export function packagesRouter(storage: LibraryStorage, jobQueue: JobQueue, database: LibraryDatabase): Router {
  const router = createRouter();

  router.use(createCatalogAndMetadataRouter(storage, jobQueue, database));
  router.use(packagesAdminRouter(storage, database));
  router.use(createReleaseArtifactsAndExportsRouter(storage, jobQueue, database));
  router.use(packagesComplianceRouter(storage, database));
  router.use(createIndexAndStatusRouter(storage, jobQueue, database));
  router.use(createClassesAndRenderingRouter(storage, database));

  return router;
}
