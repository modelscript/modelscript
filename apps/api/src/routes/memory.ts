// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * DiskANN Decoupled Engineering Memory & Dynamic-m Dataset Shard API.
 *
 * Mounted at `/api/v1/memory`:
 *   - `POST /query`                        : Dual-mode DiskANN retrieval (`latent` W_q h_t + b_q or `hybrid` text+semver pins)
 *   - `POST /index/git-diff`               : Incremental `git diff` sync into DiskANN (packages, Markdown, OWL2)
 *   - `POST /index/social`                 : Index verified social posts & RLHF Fix-It solutions into DiskANN
 *   - `GET  /stats`                        : DiskANN RAM INT8 vs NVMe FP32 storage telemetry
 *   - `GET  /chunks`                       : List DiskANN memory chunks with curation/quarantine filters
 *   - `POST /chunks/:chunkId/quarantine`   : Quarantine or restore a DiskANN memory chunk
 *   - `DELETE /chunks/:chunkId`            : Delete or tombstone a DiskANN memory chunk
 *   - `POST /compact`                      : Compact vectors, purge tombstones, and rebuild Vamana edges
 *   - `POST /datasets/compile`             : Compile raw files into deterministic `m_init`-bucketed JSONL shards
 *   - `GET  /datasets/shards`              : List compiled dataset shards
 *   - `GET  /datasets/shards/:shardId`     : Stream shard with HTTP `Range` (206 Partial Content) for Browser OPFS
 *   - `POST /federated/query`              : Federated public-only DiskANN fan-out query across trusted peer nodes
 *   - `GET  /federated/peers`              : List trusted federated DiskANN peers
 *   - `POST /federated/peers`              : Register/update a trusted federated DiskANN peer
 *   - `DELETE /federated/peers`            : Remove a trusted federated DiskANN peer
 *   - `POST /federated/sign-manifest`      : Ed25519 sign a dataset/training-recipe/memory-shard manifest (`eddsa-jcs-2022`)
 *   - `POST /federated/verify-manifest`    : Verify an Ed25519 signed dataset/training-recipe/memory-shard manifest
 *   - `POST /federated/attest`             : Record a signed `FederatedVerificationAttestation` & increment independentReproductions
 *   - `GET  /leaderboards`                 : Domain leaderboards for verified `training-recipe` entries ranked by Pass@1 * Gate1To4PassRate
 */

import type { Router } from "express";
import { Router as createRouter } from "express";
import path from "node:path";
import type { LibraryDatabase } from "../database.js";
import { getOrCreateDiskAnnService } from "../services/diskann-memory.js";
import { FederatedDiskAnnCoordinator } from "../services/federated-diskann.js";
import { createDatasetsAndShardsRouter } from "./memory/datasets-and-shards.js";
import { createFederationAndLeaderboardsRouter } from "./memory/federation-and-leaderboards.js";
import type { MemoryRouterContext } from "./memory/memory-helpers.js";
import { createQueryAndIndexingRouter } from "./memory/query-and-indexing.js";

export {
  canAccessPrivateScope,
  ed25519PublicKeyFromMultibase,
  extractEd25519PublicKeyMultibase,
  matchesParameterScaleTier,
  parseParameterScaleBillions,
  resolveCallerOrgId,
  safeJsonParse,
  signGenericPayloadEd25519,
  verifyGenericPayloadEd25519,
  type MemoryRouterContext,
  type SignGenericPayloadOptions,
  type VerifyGenericPayloadOptions,
  type VerifyGenericPayloadResult,
} from "./memory/memory-helpers.js";

export function memoryRouter(database: LibraryDatabase, storageDir: string): Router {
  const router = createRouter();
  const mlStorageDir = path.join(storageDir, "ml-memory");
  const diskann = getOrCreateDiskAnnService(database, mlStorageDir);
  const federated = new FederatedDiskAnnCoordinator(database, diskann);

  // Lazily ensure memory-shard manifest & federated verification attestation tables exist
  database.memory.ensureSchema();

  const ctx: MemoryRouterContext = {
    database,
    storageDir,
    mlStorageDir,
    diskann,
    federated,
  };

  router.use(createQueryAndIndexingRouter(ctx));
  router.use(createDatasetsAndShardsRouter(ctx));
  router.use(createFederationAndLeaderboardsRouter(ctx));

  return router;
}
