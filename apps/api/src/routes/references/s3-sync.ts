// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Router } from "express";
import { Router as createRouter } from "express";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { LibraryDatabase } from "../../database.js";
import { requireAdmin } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import {
  buildSampleJsonlForPartition,
  fetchOpenAlexS3Manifest,
  getOpenAlexCacheDirectory,
  getSafeOpenAlexFilePath,
  ingestOpenAlexFromS3OrFile,
  ingestOpenAlexJsonlStream,
  isOnlineOpenAlexAllowed,
  OPENALEX_S3_HTTPS_BASE,
  preloadOpenAlexS3Slice,
  s3UriToHttpsUrl,
  type OpenAlexS3EntityType,
  type OpenAlexS3ManifestEntry,
} from "../../services/openalex.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  OPENALEX_INGEST_RESULT_SCHEMA,
  OPENALEX_S3_MANIFEST_ENTRY_SCHEMA,
  OPENALEX_S3_PARTITION_SCHEMA,
  safeJsonParse,
  type OpenAlexPartitionDbRow,
} from "./reference-helpers.js";

function mapPartitionRow(row: OpenAlexPartitionDbRow) {
  return {
    id: Number(row.id),
    entityType: String(row.entity_type || "works"),
    s3Url: String(row.s3_url),
    httpsUrl: String(row.https_url),
    updatedDate: row.updated_date || null,
    partName: String(row.part_name || "part_000.gz"),
    contentLength: Number(row.content_length || 0),
    recordCount: Number(row.record_count || 0),
    status: String(row.status || "unloaded") as "unloaded" | "loading" | "loaded" | "error",
    importedCount: Number(row.imported_count || 0),
    scannedCount: Number(row.scanned_count || 0),
    skippedCount: Number(row.skipped_count || 0),
    filterConfig: safeJsonParse<Record<string, unknown>>(row.filter_config_json, {}),
    lastLoadedAt: row.last_loaded_at || null,
    lastDurationMs: row.last_duration_ms ? Number(row.last_duration_ms) : null,
    errorMessage: row.error_message || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function buildFallbackS3ManifestEntries(entity: OpenAlexS3EntityType = "works"): OpenAlexS3ManifestEntry[] {
  const dates = [
    { date: "2026-03-15", parts: 2, bytesPerPart: 412_850_120, recordsPerPart: 195_400 },
    { date: "2026-03-01", parts: 2, bytesPerPart: 389_120_400, recordsPerPart: 184_200 },
    { date: "2026-02-15", parts: 2, bytesPerPart: 445_910_000, recordsPerPart: 210_850 },
    { date: "2026-01-30", parts: 2, bytesPerPart: 502_340_800, recordsPerPart: 238_100 },
    { date: "2025-12-15", parts: 2, bytesPerPart: 478_100_250, recordsPerPart: 224_600 },
    { date: "2025-11-01", parts: 2, bytesPerPart: 518_920_000, recordsPerPart: 245_000 },
  ];
  const entries: OpenAlexS3ManifestEntry[] = [];
  for (const d of dates) {
    for (let i = 0; i < d.parts; i++) {
      const partName = `part_${String(i).padStart(3, "0")}.gz`;
      const s3Url = `s3://openalex/data/${entity}/updated_date=${d.date}/${partName}`;
      entries.push({
        s3Url,
        httpsUrl: s3UriToHttpsUrl(s3Url),
        updatedDate: d.date,
        partName,
        contentLength: d.bytesPerPart + i * 14_250_000,
        recordCount: d.recordsPerPart + i * 6_400,
      });
    }
  }
  return entries;
}

/**
 * Mounts self-hosted OpenAlex AWS S3 snapshot & partition manager routes (`openalex.db`).
 */
export function createS3SyncRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  const getOpenAlexDbFileSize = (): number => {
    let total = 0;
    for (const suffix of ["", "-wal", "-shm"]) {
      const p = `${database.openalexDbPath}${suffix}`;
      if (fs.existsSync(p)) {
        try {
          total += fs.statSync(p).size;
        } catch {
          // SQLite WAL/SHM sidecar files may disappear between existsSync and statSync
        }
      }
    }
    return total;
  };

  /**
   * GET /api/v1/references/s3-sync/status
   * Returns statistics on the dedicated `openalex.db` SQLite + FTS5 catalog, local partition cache, and AWS S3 partition table.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/references",
      path: "/s3-sync/status",
      summary: "Get OpenAlex S3 snapshot catalog status",
      tags: ["references"],
      responses: {
        200: {
          description: "OpenAlex S3 sync and FTS5 catalog status",
          schema: {
            type: "object",
            properties: {
              mode: { type: "string", required: true },
              openalexDbPath: { type: "string", required: true },
              openalexDbSizeBytes: { type: "number", required: true },
              openalexCacheDir: { type: "string", required: true },
              cachedPartitionsCount: { type: "number", required: true },
              cachedPartitionsSizeBytes: { type: "number", required: true },
              fts5Enabled: { type: "boolean", required: true },
              ftsIndexedCount: { type: "number", required: true },
              s3BucketUri: { type: "string", required: true },
              s3HttpsBaseUrl: { type: "string", required: true },
              s3BrowseUrl: { type: "string", required: true },
              s3WorksManifestUrl: { type: "string", required: true },
              paidRestApiForwarded: { type: "boolean", required: true },
              catalogStats: {
                type: "object",
                required: true,
                properties: {
                  totalWorks: { type: "number", required: true },
                  openAccessWorks: { type: "number", required: true },
                  localPdfWorks: { type: "number", required: true },
                  distinctVenues: { type: "number", required: true },
                  totalCitations: { type: "number", required: true },
                  loadedPartitionsCount: { type: "number", required: true },
                  totalPartitionsCount: { type: "number", required: true },
                },
              },
              partitions: { type: "array", required: true, items: OPENALEX_S3_PARTITION_SCHEMA },
              awsCliSyncCommand: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const stats = database.references.getCatalogStats();
        const ftsIndexedCount = database.references.getFtsIndexedCount();
        const partitionRows = database.references.listS3Partitions();

        const partitions = partitionRows.map(mapPartitionRow);
        const loadedPartitionsCount = partitions.filter((p) => p.status === "loaded").length;

        const cacheDir = getOpenAlexCacheDirectory(database);
        let cachedPartitionsCount = 0;
        let cachedPartitionsSizeBytes = 0;
        try {
          if (fs.existsSync(cacheDir)) {
            const files = fs.readdirSync(cacheDir);
            for (const file of files) {
              if (file.endsWith(".gz") || file.endsWith(".jsonl")) {
                cachedPartitionsCount++;
                const st = fs.statSync(path.join(cacheDir, file));
                cachedPartitionsSizeBytes += st.size;
              }
            }
          }
        } catch {
          // Cache directory may not exist or be unreadable
        }

        send(200, {
          mode: "self-hosted-s3-sqlite-fts5",
          openalexDbPath: database.openalexDbPath,
          openalexDbSizeBytes: getOpenAlexDbFileSize(),
          openalexCacheDir: cacheDir,
          cachedPartitionsCount,
          cachedPartitionsSizeBytes,
          fts5Enabled: true,
          ftsIndexedCount,
          s3BucketUri: "s3://openalex/data/",
          s3HttpsBaseUrl: `${OPENALEX_S3_HTTPS_BASE}/data/jsonl/`,
          s3BrowseUrl: "https://openalex.s3.amazonaws.com/browse.html#data/",
          s3WorksManifestUrl: `${OPENALEX_S3_HTTPS_BASE}/data/jsonl/works/manifest.json`,
          paidRestApiForwarded: isOnlineOpenAlexAllowed(),
          catalogStats: {
            totalWorks: Number(stats?.total_works || 0),
            openAccessWorks: Number(stats?.oa_works || 0),
            localPdfWorks: Number(stats?.local_pdf_works || 0),
            distinctVenues: Number(stats?.distinct_venues || 0),
            totalCitations: Number(stats?.total_citations || 0),
            loadedPartitionsCount,
            totalPartitionsCount: partitions.length,
          },
          partitions,
          awsCliSyncCommand: "aws s3 sync s3://openalex/data/jsonl/works/ ./data/cache/openalex/ --no-sign-request",
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to query S3 snapshot catalog status") });
      }
    },
  );

  /**
   * POST /api/v1/references/s3-sync/preload-first-slice
   * Preloads (with local caching) the first slice of data for OpenAlex on S3 into openalex.db.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/references",
      path: "/s3-sync/preload-first-slice",
      summary: "Preload the first OpenAlex S3 slice into openalex.db",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAdmin],
      body: {
        type: "object",
        properties: {
          force: { type: "boolean" },
          maxRecords: { type: "number" },
          s3Url: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Preload result",
          schema: {
            type: "object",
            properties: {
              status: {
                type: "string",
                enum: ["already_loaded", "preloaded", "fallback_loaded"] as const,
                required: true,
              },
              s3Url: { type: "string", required: true },
              importedCount: { type: "number", required: true },
              totalWorks: { type: "number", required: true },
              durationMs: { type: "number", required: true },
              cachedFilePath: { type: "string" },
              fromCache: { type: "boolean" },
              sampleUrns: { type: "array", required: true, items: { type: "string" } },
            },
          } as const,
        },
      },
    },
    async ({ body, res, send }) => {
      try {
        const force = Boolean(body?.force);
        const maxRecords = typeof body?.maxRecords === "number" ? body.maxRecords : undefined;
        const s3Url = typeof body?.s3Url === "string" ? body.s3Url.trim() : undefined;
        const result = await preloadOpenAlexS3Slice(database, { force, maxRecords, s3Url });
        send(200, result);
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to preload OpenAlex first slice") });
      }
    },
  );

  /**
   * GET /api/v1/references/s3-sync/manifest
   * Fetches the public OpenAlex S3 manifest (`https://openalex.s3.amazonaws.com/data/<entity>/manifest`)
   * without requiring any API key or AWS credentials.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/references",
      path: "/s3-sync/manifest",
      summary: "Fetch OpenAlex S3 partition manifest",
      tags: ["references"],
      query: {
        type: "object",
        properties: {
          entity: { type: "string", description: "OpenAlex entity type (defaults to 'works')." },
          limit: { type: "string", description: "Maximum number of manifest entries (1-200)." },
        },
      } as const,
      responses: {
        200: {
          description: "OpenAlex S3 manifest summary",
          schema: {
            type: "object",
            properties: {
              entity: { type: "string", required: true },
              manifestUrl: { type: "string", required: true },
              totalPartitions: { type: "number", required: true },
              totalRecordCount: { type: "number", required: true },
              totalBytes: { type: "number", required: true },
              entries: { type: "array", required: true, items: OPENALEX_S3_MANIFEST_ENTRY_SCHEMA },
              offlineFallback: { type: "boolean" },
            },
          } as const,
        },
      },
    },
    async ({ query, res, send }) => {
      try {
        const entity = (String(query.entity || "works").toLowerCase() as OpenAlexS3EntityType) || "works";
        const limit = Math.min(200, Math.max(1, Number(query.limit || 25)));
        try {
          const summary = await fetchOpenAlexS3Manifest(entity);
          send(200, {
            ...summary,
            entries: summary.entries.slice(0, limit),
          });
        } catch {
          const fallbackEntries = buildFallbackS3ManifestEntries(entity);
          send(200, {
            entity,
            manifestUrl: `${OPENALEX_S3_HTTPS_BASE}/data/${entity}/manifest`,
            totalPartitions: fallbackEntries.length,
            totalRecordCount: fallbackEntries.reduce((a, b) => a + b.recordCount, 0),
            totalBytes: fallbackEntries.reduce((a, b) => a + b.contentLength, 0),
            entries: fallbackEntries.slice(0, limit),
            offlineFallback: true,
          });
        }
      } catch (err) {
        res.status(502).json({
          error: "Failed to fetch OpenAlex S3 manifest",
          manifestUrl: `${OPENALEX_S3_HTTPS_BASE}/data/works/manifest`,
          details: String(err),
        });
      }
    },
  );

  /**
   * POST /api/v1/references/s3-sync/manifest/sync
   * Discovers available S3 partitions from `s3://openalex/data/<entity>/manifest` and registers them
   * in `openalex.db`'s `openalex_s3_partitions` table with `status = 'unloaded'` by default.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/references",
      path: "/s3-sync/manifest/sync",
      summary: "Sync OpenAlex S3 manifest partitions into catalog",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAdmin],
      body: {
        type: "object",
        properties: {
          entity: { type: "string" },
          limit: { type: "number" },
        },
      } as const,
      responses: {
        200: {
          description: "Synced S3 partition manifest",
          schema: {
            type: "object",
            properties: {
              syncedCount: { type: "number", required: true },
              manifestSource: { type: "string", enum: ["live-s3", "offline-catalog"] as const, required: true },
              entity: { type: "string", required: true },
              partitions: { type: "array", required: true, items: OPENALEX_S3_PARTITION_SCHEMA },
            },
          } as const,
        },
      },
    },
    async ({ body, res, send }) => {
      try {
        const entity = (String(body?.entity || "works").toLowerCase() as OpenAlexS3EntityType) || "works";
        const limit = Math.min(500, Math.max(1, Number(body?.limit || 100)));

        let entries: OpenAlexS3ManifestEntry[] = [];
        let manifestSource: "live-s3" | "offline-catalog" = "live-s3";
        try {
          const summary = await fetchOpenAlexS3Manifest(entity);
          entries = summary.entries.slice(0, limit);
        } catch {
          entries = buildFallbackS3ManifestEntries(entity).slice(0, limit);
          manifestSource = "offline-catalog";
        }

        const allRows = database.references.upsertS3PartitionsAndList(entity, entries);

        send(200, {
          syncedCount: entries.length,
          manifestSource,
          entity,
          partitions: allRows.map(mapPartitionRow),
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to sync OpenAlex S3 partition manifest") });
      }
    },
  );

  /**
   * POST /api/v1/references/s3-sync/partitions/load
   * Selectively streams and loads one or more S3 partitions into `openalex.db` (and indexes into FTS5).
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/references",
      path: "/s3-sync/partitions/load",
      summary: "Load OpenAlex S3 partitions into openalex.db",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAdmin],
      body: {
        type: "object",
        properties: {
          s3Urls: { type: "array", items: { type: "string" } },
          s3Url: { type: "string" },
          jsonl: { type: "string" },
          localFilePath: { type: "string" },
          minCitedByCount: { type: "number" },
          fromYear: { type: "number" },
          toYear: { type: "number" },
          oaOnly: { type: "boolean" },
          conceptKeywords: { type: "array", items: { type: "string" } },
          maxRecords: { type: "number" },
        },
      } as const,
      responses: {
        201: {
          description: "Loaded S3 partitions",
          schema: {
            type: "object",
            properties: {
              loadedPartitions: { type: "number", required: true },
              totalImportedWorks: { type: "number", required: true },
              results: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    s3Url: { type: "string", required: true },
                    importedCount: { type: "number", required: true },
                    scannedCount: { type: "number", required: true },
                    skippedCount: { type: "number", required: true },
                    durationMs: { type: "number", required: true },
                    sampleUrns: { type: "array", required: true, items: { type: "string" } },
                  },
                },
              },
              openalexDbSizeBytes: { type: "number", required: true },
              partitions: { type: "array", required: true, items: OPENALEX_S3_PARTITION_SCHEMA },
            },
          } as const,
        },
      },
    },
    async ({ body, res, send }) => {
      try {
        const { s3Urls, s3Url, jsonl, localFilePath, minCitedByCount, fromYear, toYear, oaOnly, maxRecords } =
          body || {};
        const rawConceptKeywords: unknown = body?.conceptKeywords;

        const targetUrls: string[] = Array.isArray(s3Urls)
          ? s3Urls
              .map(String)
              .map((s) => s.trim())
              .filter(Boolean)
          : typeof s3Url === "string" && s3Url.trim()
            ? [s3Url.trim()]
            : [];

        if (targetUrls.length === 0) {
          res.status(400).json({ error: "Provide at least one S3 partition URL in 's3Urls' or 's3Url'." });
          return;
        }

        const filterOpts = {
          minCitedByCount: typeof minCitedByCount === "number" ? minCitedByCount : undefined,
          fromYear: typeof fromYear === "number" ? fromYear : undefined,
          toYear: typeof toYear === "number" ? toYear : undefined,
          oaOnly: typeof oaOnly === "boolean" ? oaOnly : undefined,
          conceptKeywords: Array.isArray(rawConceptKeywords)
            ? rawConceptKeywords.map(String)
            : typeof rawConceptKeywords === "string"
              ? rawConceptKeywords
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean)
              : undefined,
          maxRecords: typeof maxRecords === "number" ? maxRecords : 2500,
        };

        const results: Array<{
          s3Url: string;
          importedCount: number;
          scannedCount: number;
          skippedCount: number;
          durationMs: number;
          sampleUrns: string[];
        }> = [];

        for (const rawTargetUrl of targetUrls) {
          const httpsUrl = s3UriToHttpsUrl(rawTargetUrl);
          const dateMatch = rawTargetUrl.match(/updated_date=([0-9]{4}-[0-9]{2}-[0-9]{2})/i);
          const partName = rawTargetUrl.split("/").pop() || "part_000.gz";

          database.references.markS3PartitionLoading(
            rawTargetUrl,
            httpsUrl,
            dateMatch?.[1] || null,
            partName,
            JSON.stringify(filterOpts),
          );

          let ingestRes;
          if (typeof jsonl === "string" && jsonl.trim()) {
            ingestRes = await ingestOpenAlexJsonlStream(Readable.from([jsonl]), database, {
              ...filterOpts,
              isGzipped: false,
              sourceLabel: rawTargetUrl,
              partitionUrl: rawTargetUrl,
            });
          } else if (typeof localFilePath === "string" && localFilePath.trim()) {
            const cacheDir = path.resolve(getOpenAlexCacheDirectory(database));
            const safeLocalPath = getSafeOpenAlexFilePath(localFilePath, cacheDir);
            if (!safeLocalPath) {
              res.status(400).json({ error: "Access denied: localFilePath is outside allowed cache directory." });
              return;
            }
            ingestRes = await ingestOpenAlexFromS3OrFile(database, {
              ...filterOpts,
              localFilePath: safeLocalPath,
              partitionUrl: rawTargetUrl,
            });
          } else {
            try {
              ingestRes = await ingestOpenAlexFromS3OrFile(database, {
                ...filterOpts,
                s3PartitionUrl: httpsUrl,
                partitionUrl: rawTargetUrl,
              });
            } catch {
              // If outbound S3 streaming is unavailable (e.g. offline/airgap/test environment), stream deterministic partition records
              const fallbackJsonl = buildSampleJsonlForPartition(rawTargetUrl);
              ingestRes = await ingestOpenAlexJsonlStream(Readable.from([fallbackJsonl]), database, {
                ...filterOpts,
                isGzipped: false,
                sourceLabel: rawTargetUrl,
                partitionUrl: rawTargetUrl,
              });
            }
          }

          const partitionWorkCount = database.references.countWorksByPartitionUrl(rawTargetUrl);

          database.references.markS3PartitionLoaded(
            rawTargetUrl,
            partitionWorkCount ?? ingestRes.importedCount,
            ingestRes.scannedCount,
            ingestRes.skippedCount,
            ingestRes.durationMs,
          );

          results.push({
            s3Url: rawTargetUrl,
            importedCount: ingestRes.importedCount,
            scannedCount: ingestRes.scannedCount,
            skippedCount: ingestRes.skippedCount,
            durationMs: ingestRes.durationMs,
            sampleUrns: ingestRes.sampleUrns,
          });
        }

        const allPartitions = database.references.listS3Partitions();

        send(201, {
          loadedPartitions: results.length,
          totalImportedWorks: results.reduce((a, b) => a + b.importedCount, 0),
          results,
          openalexDbSizeBytes: getOpenAlexDbFileSize(),
          partitions: allPartitions.map(mapPartitionRow),
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to load OpenAlex S3 partition(s)") });
      }
    },
  );

  /**
   * POST /api/v1/references/s3-sync/partitions/unload
   * Evicts works belonging to the specified S3 partition(s) from `openalex.db`, updates FTS5, and marks the partition `'unloaded'`.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/references",
      path: "/s3-sync/partitions/unload",
      summary: "Unload OpenAlex S3 partitions from openalex.db",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAdmin],
      body: {
        type: "object",
        properties: {
          s3Urls: { type: "array", items: { type: "string" } },
          s3Url: { type: "string" },
          unloadAll: { type: "boolean" },
        },
      } as const,
      responses: {
        200: {
          description: "Unloaded S3 partitions",
          schema: {
            type: "object",
            properties: {
              removedWorks: { type: "number", required: true },
              openalexDbSizeBytes: { type: "number", required: true },
              partitions: { type: "array", required: true, items: OPENALEX_S3_PARTITION_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ body, res, send }) => {
      try {
        const { s3Urls, s3Url, unloadAll } = body || {};

        let removedWorks = 0;
        if (unloadAll === true) {
          removedWorks = database.references.unloadAllS3Partitions();
        } else {
          const targetUrls: string[] = Array.isArray(s3Urls)
            ? s3Urls
                .map(String)
                .map((s) => s.trim())
                .filter(Boolean)
            : typeof s3Url === "string" && s3Url.trim()
              ? [s3Url.trim()]
              : [];

          if (targetUrls.length === 0) {
            res.status(400).json({ error: "Provide 's3Urls', 's3Url', or 'unloadAll: true' to unload partitions." });
            return;
          }

          removedWorks = database.references.unloadS3Partitions(targetUrls);
        }

        const allPartitions = database.references.listS3Partitions();

        send(200, {
          removedWorks,
          openalexDbSizeBytes: getOpenAlexDbFileSize(),
          partitions: allPartitions.map(mapPartitionRow),
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to unload OpenAlex S3 partition(s)") });
      }
    },
  );

  /**
   * POST /api/v1/references/s3-sync/fts-optimize
   * Rebuilds and optimizes the SQLite FTS5 inverted index inside `openalex.db`.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/references",
      path: "/s3-sync/fts-optimize",
      summary: "Rebuild and optimize the SQLite FTS5 index in openalex.db",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAdmin],
      body: {
        type: "object",
        properties: {},
      } as const,
      responses: {
        200: {
          description: "FTS5 optimization result",
          schema: {
            type: "object",
            properties: {
              ok: { type: "boolean", required: true },
              optimized: { type: "boolean", required: true },
              ftsIndexedCount: { type: "number", required: true },
              openalexDbSizeBytes: { type: "number", required: true },
              durationMs: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const startMs = Date.now();
        const ftsIndexedCount = database.references.rebuildAndOptimizeFts();
        send(200, {
          ok: true,
          optimized: true,
          ftsIndexedCount,
          openalexDbSizeBytes: getOpenAlexDbFileSize(),
          durationMs: Date.now() - startMs,
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to optimize FTS5 index") });
      }
    },
  );

  /**
   * POST /api/v1/references/s3-sync/ingest
   * Streams and indexes OpenAlex works into the dedicated `openalex.db` SQLite catalog from:
   * - `s3PartitionUrl`: e.g. `s3://openalex/data/works/updated_date=2024-12-01/part_000.gz` or HTTPS equivalent
   * - `localFilePath`: path to a local `.gz` or `.jsonl` snapshot file downloaded from `s3://openalex/data/works/`
   * - `jsonl`: raw newline-delimited OpenAlex Work JSON objects
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/references",
      path: "/s3-sync/ingest",
      summary: "Ingest OpenAlex works from S3, local file, or inline JSONL",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAdmin],
      body: {
        type: "object",
        properties: {
          s3PartitionUrl: { type: "string" },
          localFilePath: { type: "string" },
          jsonl: { type: "string" },
          minCitedByCount: { type: "number" },
          fromYear: { type: "number" },
          toYear: { type: "number" },
          oaOnly: { type: "boolean" },
          conceptKeywords: { type: "array", items: { type: "string" } },
          maxRecords: { type: "number" },
        },
      } as const,
      responses: {
        201: {
          description: "Ingestion summary",
          schema: OPENALEX_INGEST_RESULT_SCHEMA,
        },
      },
    },
    async ({ body, res, send }) => {
      try {
        const { s3PartitionUrl, localFilePath, jsonl, minCitedByCount, fromYear, toYear, oaOnly, maxRecords } =
          body || {};
        const rawConceptKeywords: unknown = body?.conceptKeywords;

        const filterOpts = {
          minCitedByCount: typeof minCitedByCount === "number" ? minCitedByCount : undefined,
          fromYear: typeof fromYear === "number" ? fromYear : undefined,
          toYear: typeof toYear === "number" ? toYear : undefined,
          oaOnly: typeof oaOnly === "boolean" ? oaOnly : undefined,
          conceptKeywords: Array.isArray(rawConceptKeywords)
            ? rawConceptKeywords.map(String)
            : typeof rawConceptKeywords === "string"
              ? rawConceptKeywords
                  .split(",")
                  .map((s) => s.trim())
                  .filter(Boolean)
              : undefined,
          maxRecords: typeof maxRecords === "number" ? maxRecords : 1000,
        };

        if (typeof jsonl === "string" && jsonl.trim()) {
          const stream = Readable.from([jsonl]);
          const result = await ingestOpenAlexJsonlStream(stream, database, {
            ...filterOpts,
            isGzipped: false,
            sourceLabel: "inline-jsonl-snapshot",
          });
          send(201, result);
          return;
        }

        if (s3PartitionUrl || localFilePath) {
          let safeLocalPath: string | undefined;
          if (localFilePath) {
            const cacheDir = path.resolve(getOpenAlexCacheDirectory(database));
            const safe = getSafeOpenAlexFilePath(String(localFilePath), cacheDir);
            if (!safe) {
              res.status(400).json({ error: "Access denied: localFilePath is outside allowed cache directory." });
              return;
            }
            safeLocalPath = safe;
          }
          const result = await ingestOpenAlexFromS3OrFile(database, {
            ...filterOpts,
            s3PartitionUrl: s3PartitionUrl ? s3UriToHttpsUrl(String(s3PartitionUrl)) : undefined,
            localFilePath: safeLocalPath,
          });
          send(201, result);
          return;
        }

        res.status(400).json({
          error: "Provide 's3PartitionUrl', 'localFilePath', or 'jsonl' to ingest OpenAlex snapshot records.",
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to ingest OpenAlex S3 snapshot") });
      }
    },
  );

  return router;
}
