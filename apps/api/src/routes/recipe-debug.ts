// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Dataset & Training-Recipe Pre-Flight Debugger, Semantic Diff, Decontamination Scanner,
 * Single-Example X-Ray Diagnostics, Immutable Overlay Patches, Blast-Radius Lineage,
 * Columnar Shard Browser, Bulk Actions & Automated Post-Train Release API.
 *
 * Mounted at `/api/v1/recipes`:
 *   - `POST /preflight`           : Pre-flight Data Nutrition Label, Dynamic-m VRAM savings, reward-hacking & live DiskANN symbol coverage
 *   - `POST /diff`                : Semantic dataset version diff (`v1..v2`)
 *   - `POST /decontaminate`       : Train/Eval exact, 4-gram Jaccard & optional isomorphic hypergraph decontamination audit
 *   - `POST /coverage-and-fill`   : Geometric `m_init` & parameter manifold coverage analysis + certified ConstrainedZonotope fill synthesis
 *   - `POST /check-constraints`   : Exact ConstrainedZonotope feasibility, tightened parameter bounds, volume retention & conflicting constraint IDs
 *   - `POST /xray`                : Single-example 1-step Dynamic-m X-Ray (token heatmap + layer waterfall + ξ* worst-case corner)
 *   - `GET  /patches`             : List immutable dataset overlay patches (filtered by `recipeName` / `exampleId`)
 *   - `POST /patches`             : Create an immutable overlay patch (`quarantine` | `patch_source` | `hypergraph_override`)
 *   - `GET  /lineage/:exampleId`  : Compute Blast Radius for an `exampleId` or URI substring across patches, compiled shards, and DiskANN memory chunks
 *   - `POST /browse-shard`        : Paginated columnar shard browser joining active overlay patches with server-side filtering & sorting
 *   - `POST /bulk-action`         : Bulk `quarantine` overlay patch insertion or `spawn_campaign` sprint creation for failing examples
 *   - `POST /release-posttrain`   : Snapshot `consensus_reached`/`adjudicated` RLHF challenges into compiled `dataset-posttrain` shards + Ed25519 signed manifest
 */

import type { Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../database.js";
import { analysisAndXrayRouter } from "./recipe-debug/analysis-and-xray.js";
import { patchesAndLineageRouter } from "./recipe-debug/patches-and-lineage.js";
import { shardBrowserAndReleaseRouter } from "./recipe-debug/shard-browser-and-release.js";

export function recipeDebugRouter(database: LibraryDatabase, storageDir?: string): Router {
  const router = createRouter();
  router.use(analysisAndXrayRouter(database));
  router.use(patchesAndLineageRouter(database, storageDir));
  router.use(shardBrowserAndReleaseRouter(database, storageDir));
  return router;
}
