// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Umbrella Corpus Package Compiler & AI Lab Export Routes.
 *
 * Mounted at `/api/v1/corpus`.
 */

import type { NextFunction, Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../database.js";
import { optionalAuth, requireAuth } from "../middleware/auth-middleware.js";
import {
  compileCorpusRelease,
  exportCorpusRelease,
  listCorpusReleases,
  previewCorpusMixture,
  type CompiledCorpusRow,
  type CorpusExportFormat,
} from "../services/corpus-compiler.js";
import type {
  CorpusMixtureSpec as BaseCorpusMixtureSpec,
  CorpusDecontaminationReport,
  CorpusLockEntry,
  CorpusPhase,
  CorpusReleaseRecord,
  WikiTier,
} from "../services/encyclopedia-types.js";
import { distributeCreditRoyalties, getCreatorEarningsSummary } from "../services/provenance-attribution.js";

export interface CorpusMixtureSpec extends BaseCorpusMixtureSpec {
  spaceId?: string | undefined;
}

export interface SpaceScopedCorpusReleaseRecord extends CorpusReleaseRecord {
  spaceId?: string | null | undefined;
}

const VALID_PHASES: ReadonlySet<CorpusPhase> = new Set(["pretrain", "sft", "dpo", "rlvr-train", "rlvr-eval"]);

const VALID_TIERS: ReadonlySet<WikiTier> = new Set(["virtual", "draft", "compiled", "peer_reviewed", "gold"]);

function parseStringArray(val: unknown): string[] | undefined {
  if (!Array.isArray(val)) return undefined;
  const cleaned = val
    .filter((v): v is string => typeof v === "string")
    .map((s) => s.trim())
    .filter(Boolean);
  return cleaned.length > 0 ? cleaned : undefined;
}

function parseMixtureSpec(body: unknown): { spec?: CorpusMixtureSpec; error?: string } {
  const raw = (body ?? {}) as Record<string, unknown>;
  const phase = raw["phase"];
  if (typeof phase !== "string" || !VALID_PHASES.has(phase as CorpusPhase)) {
    return {
      error: "Invalid or missing 'phase'. Expected one of: pretrain, sft, dpo, rlvr-train, rlvr-eval.",
    };
  }

  let minTier: WikiTier | undefined;
  if (raw["minTier"] !== undefined && raw["minTier"] !== null) {
    if (typeof raw["minTier"] !== "string" || !VALID_TIERS.has(raw["minTier"] as WikiTier)) {
      return {
        error: "Invalid 'minTier'. Expected one of: virtual, draft, compiled, peer_reviewed, gold.",
      };
    }
    minTier = raw["minTier"] as WikiTier;
  }

  const spec: CorpusMixtureSpec = {
    phase: phase as CorpusPhase,
  };

  if (typeof raw["packageName"] === "string" && raw["packageName"].trim()) {
    spec.packageName = raw["packageName"].trim();
  }
  if (typeof raw["version"] === "string" && raw["version"].trim()) {
    spec.version = raw["version"].trim();
  }
  if (typeof raw["spaceId"] === "string" && raw["spaceId"].trim()) {
    spec.spaceId = raw["spaceId"].trim();
  }
  const domains = parseStringArray(raw["domains"]);
  if (domains) spec.domains = domains;
  const allowedLicenses = parseStringArray(raw["allowedLicenses"]);
  if (allowedLicenses) spec.allowedLicenses = allowedLicenses;
  if (minTier) spec.minTier = minTier;
  const excludeSourceModels = parseStringArray(raw["excludeSourceModels"]);
  if (excludeSourceModels) spec.excludeSourceModels = excludeSourceModels;
  if (typeof raw["includeRawVariants"] === "boolean") {
    spec.includeRawVariants = raw["includeRawVariants"];
  }
  if (typeof raw["deduplicateTransclusions"] === "boolean") {
    spec.deduplicateTransclusions = raw["deduplicateTransclusions"];
  }

  return { spec };
}

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function buildSourceSpaceLookup(database: LibraryDatabase): {
  wikiSpaces: Map<string, string>;
  qaSpaces: Map<string, string>;
} {
  const wikiSpaces = new Map<string, string>();
  const qaSpaces = new Map<string, string>();
  try {
    const wikiRows = database.db
      .prepare(`SELECT slug, space_id FROM wiki_articles WHERE space_id IS NOT NULL`)
      .all() as Array<{ slug: string; space_id: string }>;
    for (const r of wikiRows) {
      wikiSpaces.set(r.slug, r.space_id);
    }
  } catch {
    // Ignore if table lacks space_id in minimal test DBs
  }
  try {
    const qaRows = database.db
      .prepare(`SELECT id, space_id FROM qa_threads WHERE space_id IS NOT NULL`)
      .all() as Array<{ id: string; space_id: string }>;
    for (const r of qaRows) {
      qaSpaces.set(r.id, r.space_id);
    }
  } catch {
    // Ignore if table lacks space_id in minimal test DBs
  }
  return { wikiSpaces, qaSpaces };
}

function filterCorpusRowsForSpace<T extends CompiledCorpusRow>(
  database: LibraryDatabase,
  rows: T[],
  spaceId: string | undefined,
): T[] {
  if (!spaceId) return rows;
  const { wikiSpaces, qaSpaces } = buildSourceSpaceLookup(database);
  return rows.filter((row) => {
    const slug = typeof row["slug"] === "string" ? row["slug"] : undefined;
    const wikiSpace = (slug ? wikiSpaces.get(slug) : undefined) ?? wikiSpaces.get(row.id);
    if (wikiSpace !== undefined && wikiSpace !== spaceId) {
      return false;
    }
    const qaId =
      typeof row["canonicalQaId"] === "string"
        ? row["canonicalQaId"]
        : typeof row["threadId"] === "string"
          ? row["threadId"]
          : row.id;
    const qaSpace = qaSpaces.get(qaId);
    if (qaSpace !== undefined && qaSpace !== spaceId) {
      return false;
    }
    return true;
  });
}

function listCorpusReleasesWithSpace(
  database: LibraryDatabase,
  opts: { phase?: CorpusPhase; spaceId?: string; limit?: number },
): SpaceScopedCorpusReleaseRecord[] {
  if (!opts.spaceId) {
    const releases = listCorpusReleases(database, {
      ...(opts.phase ? { phase: opts.phase } : {}),
      ...(opts.limit !== undefined ? { limit: opts.limit } : {}),
    });
    const spaceMap = new Map<string, string | null>();
    try {
      const rows = database.db.prepare(`SELECT id, space_id FROM corpus_releases`).all() as Array<{
        id: string;
        space_id: string | null;
      }>;
      for (const r of rows) {
        spaceMap.set(r.id, r.space_id ?? null);
      }
    } catch {
      // Ignore if space_id column missing
    }
    return releases.map((rel) => ({
      ...rel,
      spaceId: spaceMap.get(rel.id) ?? null,
    }));
  }

  const limit = Math.max(1, Math.min(200, opts.limit ?? 50));
  const where: string[] = ["space_id = ?"];
  const params: unknown[] = [opts.spaceId];
  if (opts.phase) {
    where.push("phase = ?");
    params.push(opts.phase);
  }
  const rows = database.db
    .prepare(`SELECT * FROM corpus_releases WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC LIMIT ?`)
    .all(...params, limit) as Array<{
    id: string;
    package_name: string;
    version: string;
    phase: CorpusPhase;
    space_id: string | null;
    lockfile_json: string;
    license_summary_json: string;
    artifact_manifest_json: string;
    decontam_report_json: string;
    row_count: number;
    token_count: number;
    created_at: string;
  }>;

  return rows.map((row) => ({
    id: row.id,
    packageName: row.package_name,
    version: row.version,
    phase: row.phase,
    spaceId: row.space_id ?? null,
    lockfile: safeJsonParse<CorpusLockEntry[]>(row.lockfile_json, []),
    licenseSummary: safeJsonParse<Record<string, number>>(row.license_summary_json, {}),
    artifactManifest: safeJsonParse<Record<string, unknown>>(row.artifact_manifest_json, {}),
    decontamReport: safeJsonParse<CorpusDecontaminationReport>(row.decontam_report_json, {
      checkedEvalCount: 0,
      candidateCount: 0,
      quarantinedCount: 0,
      quarantinedIds: [],
      contaminationRate: 0,
      ngramSize: 13,
    }),
    rowCount: row.row_count,
    tokenCount: row.token_count,
    createdAt: row.created_at,
  }));
}

/**
 * Express router for corpus mixture previews, authenticated corpus builds,
 * release listings, and JSONL / manifest / lockfile exports.
 */
export function corpusRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  // Ensure req.database is always bound for downstream auth middleware
  router.use((req: Request, _res: Response, next: NextFunction) => {
    if (!req.database) {
      req.database = database;
    }
    next();
  });

  /**
   * GET /releases — List compiled corpus releases, optionally filtered by `phase` and `spaceId`.
   */
  router.get("/releases", (req: Request, res: Response) => {
    const rawPhase = typeof req.query["phase"] === "string" ? req.query["phase"].trim() : "";
    if (rawPhase && !VALID_PHASES.has(rawPhase as CorpusPhase)) {
      res.status(400).json({ error: `Invalid phase '${rawPhase}'.` });
      return;
    }

    const rawSpaceId = typeof req.query["spaceId"] === "string" ? req.query["spaceId"].trim() : "";
    const rawLimit = typeof req.query["limit"] === "string" ? Number(req.query["limit"]) : undefined;
    const limit = rawLimit !== undefined && Number.isFinite(rawLimit) ? rawLimit : undefined;

    const listOpts: { phase?: CorpusPhase; spaceId?: string; limit?: number } = {};
    if (rawPhase) listOpts.phase = rawPhase as CorpusPhase;
    if (rawSpaceId) listOpts.spaceId = rawSpaceId;
    if (limit !== undefined) listOpts.limit = limit;

    const releases = listCorpusReleasesWithSpace(database, listOpts);
    res.json({ releases });
  });

  /**
   * POST /mixture/preview — Dry-run preview of a corpus mixture specification.
   */
  router.post("/mixture/preview", (req: Request, res: Response) => {
    const parsed = parseMixtureSpec(req.body);
    if (!parsed.spec) {
      res.status(400).json({ error: parsed.error });
      return;
    }

    const preview = previewCorpusMixture(database, parsed.spec);
    if (parsed.spec.spaceId) {
      const filteredSamples = filterCorpusRowsForSpace(database, preview.sampleRows, parsed.spec.spaceId);
      res.json({
        ...preview,
        spaceId: parsed.spec.spaceId,
        sampleRows: filteredSamples,
      });
      return;
    }
    res.json(preview);
  });

  /**
   * POST /build — Compile and persist a corpus release (authenticated).
   */
  router.post("/build", requireAuth, (req: Request, res: Response) => {
    const parsed = parseMixtureSpec(req.body);
    if (!parsed.spec) {
      res.status(400).json({ error: parsed.error });
      return;
    }

    const result = compileCorpusRelease(database, parsed.spec);
    if (parsed.spec.spaceId) {
      const spaceId = parsed.spec.spaceId;
      const filteredRows = filterCorpusRowsForSpace(database, result.rows, spaceId);
      const tokenCount =
        filteredRows.length === result.rows.length
          ? result.release.tokenCount
          : filteredRows.reduce((acc, r) => acc + (typeof r.tokenCount === "number" ? r.tokenCount : 0), 0);

      const updatedManifest: Record<string, unknown> = {
        ...result.release.artifactManifest,
        spaceId,
      };
      try {
        database.db
          .prepare(
            `UPDATE corpus_releases
             SET space_id = ?, artifact_manifest_json = ?, row_count = ?, token_count = ?
             WHERE id = ?`,
          )
          .run(spaceId, JSON.stringify(updatedManifest), filteredRows.length, tokenCount, result.release.id);
      } catch {
        // Ignore if space_id column missing in legacy minimal DBs
      }

      const releaseWithSpace: SpaceScopedCorpusReleaseRecord = {
        ...result.release,
        spaceId,
        artifactManifest: updatedManifest,
        rowCount: filteredRows.length,
        tokenCount,
      };
      res.status(201).json({
        ...result,
        rows: filteredRows,
        release: releaseWithSpace,
      });
      return;
    }

    res.status(201).json(result);
  });

  /**
   * GET /contributors/:username — Aggregate encyclopedia, Q&A, provenance, and creator royalty
   * contribution statistics for a user profile.
   */
  router.get("/contributors/:username", optionalAuth, (req: Request, res: Response) => {
    const username = String(req.params["username"] || "").trim();
    if (!username) {
      res.status(400).json({ error: "Username is required." });
      return;
    }

    const user = database.getUserByUsername(username);
    if (!user) {
      res.status(404).json({ error: `User '${username}' not found.` });
      return;
    }

    const queryCount = (sql: string, ...params: unknown[]): number => {
      try {
        const row = database.db.prepare(sql).get(...params) as { cnt?: number } | undefined;
        return Number(row?.cnt ?? 0);
      } catch {
        return 0;
      }
    };

    const qaThreads = queryCount(`SELECT COUNT(*) AS cnt FROM qa_threads WHERE author_id = ?`, user.id);
    const verifiedAnswers = queryCount(
      `SELECT COUNT(*) AS cnt FROM qa_answers WHERE author_id = ? AND is_compiler_verified = 1`,
      user.id,
    );
    const graduatedSft = queryCount(
      `SELECT COUNT(*) AS cnt FROM qa_threads WHERE author_id = ? AND status = 'graduated'`,
      user.id,
    );
    const provenanceNodes = queryCount(
      `SELECT COUNT(*) AS cnt FROM provenance_nodes WHERE author_user_id = ?`,
      user.id,
    );

    const wikiSpaceArticles = queryCount(
      `SELECT COUNT(*) AS cnt
       FROM wiki_articles wa
       INNER JOIN spaces s ON s.id = wa.space_id
       WHERE s.user_id = ?`,
      user.id,
    );
    const sourceCommitNodes = queryCount(
      `SELECT COUNT(*) AS cnt
       FROM provenance_nodes
       WHERE author_user_id = ? AND node_kind = 'source-commit'`,
      user.id,
    );
    const wikiContributions = wikiSpaceArticles + sourceCommitNodes;

    let recentQaThreads: Array<{
      id: string;
      title: string;
      domain: string;
      status: string;
      upvotes: number;
      createdAt: string;
    }> = [];
    try {
      const rows = database.db
        .prepare(
          `SELECT id, title, domain, status, upvotes, created_at
           FROM qa_threads
           WHERE author_id = ?
           ORDER BY created_at DESC, id DESC
           LIMIT 10`,
        )
        .all(user.id) as Array<{
        id: string;
        title: string;
        domain: string;
        status: string;
        upvotes: number;
        created_at: string;
      }>;
      recentQaThreads = rows.map((r) => ({
        id: r.id,
        title: r.title,
        domain: r.domain,
        status: r.status,
        upvotes: Number(r.upvotes ?? 0),
        createdAt: r.created_at,
      }));
    } catch {
      recentQaThreads = [];
    }

    let earnings: ReturnType<typeof getCreatorEarningsSummary> = {
      userId: user.id,
      totalEarnedCredits: 0,
      byReason: {},
      retrievalReceiptCount: 0,
      attributedArtifactsCount: 0,
      recentPayouts: [],
    };
    try {
      earnings = getCreatorEarningsSummary(database, user.id);
    } catch {
      // Minimal test DBs may omit royalty ledger tables
    }

    res.json({
      username: user.username,
      userId: user.id,
      stats: {
        wikiContributions,
        qaThreads,
        verifiedAnswers,
        graduatedSft,
        provenanceNodes,
      },
      earnings,
      recentQaThreads,
    });
  });

  /**
   * GET /releases/:id/export — Export a release as JSONL, manifest JSON, lockfile JSON,
   * WebDataset POSIX TAR, or columnar JSON.
   */
  router.get("/releases/:id/export", optionalAuth, (req: Request, res: Response) => {
    const releaseId = String(req.params["id"] || "").trim();
    if (!releaseId) {
      res.status(400).json({ error: "Release ID or package reference is required." });
      return;
    }

    const rawFormat = typeof req.query["format"] === "string" ? req.query["format"].trim() : "jsonl";
    const validFormats: readonly CorpusExportFormat[] = ["jsonl", "manifest", "lockfile", "webdataset", "columnar"];
    if (!validFormats.includes(rawFormat as CorpusExportFormat)) {
      res.status(400).json({
        error: "Invalid 'format'. Expected 'jsonl', 'manifest', 'lockfile', 'webdataset', or 'columnar'.",
      });
      return;
    }

    const rawSplit = typeof req.query["split"] === "string" ? req.query["split"].trim() : undefined;
    if (rawSplit && !["canonical", "variants", "dpo"].includes(rawSplit)) {
      res.status(400).json({ error: "Invalid 'split'. Expected 'canonical', 'variants', or 'dpo'." });
      return;
    }

    const exportOpts: { format?: CorpusExportFormat; split?: "canonical" | "variants" | "dpo" } = {
      format: rawFormat as CorpusExportFormat,
    };
    if (rawSplit) {
      exportOpts.split = rawSplit as "canonical" | "variants" | "dpo";
    }

    const exported = exportCorpusRelease(database, releaseId, exportOpts);

    if (!exported) {
      res.status(404).json({ error: `Corpus release '${releaseId}' not found.` });
      return;
    }

    const rawSpendCredits = typeof req.query["spendCredits"] === "string" ? Number(req.query["spendCredits"]) : NaN;
    if (Number.isFinite(rawSpendCredits) && rawSpendCredits > 0 && req.user?.id) {
      const provenanceCid =
        typeof exported.release.artifactManifest?.["provenanceCid"] === "string"
          ? exported.release.artifactManifest["provenanceCid"]
          : undefined;
      if (provenanceCid) {
        try {
          distributeCreditRoyalties(database, {
            spendCredits: rawSpendCredits,
            payerUserId: req.user.id,
            artifactCid: provenanceCid,
          });
        } catch {
          // Non-blocking royalty settlement
        }
      }
    }

    res.setHeader("X-Corpus-Sha256", exported.sha256);

    if (exported.format === "webdataset") {
      res.setHeader("Content-Type", "application/x-tar");
      res.setHeader("Content-Disposition", `attachment; filename="${exported.filename}"`);
      res.status(200).send(exported.body);
      return;
    }

    if (exported.format === "manifest" || exported.format === "lockfile" || exported.format === "columnar") {
      res.setHeader("Content-Type", "application/json; charset=utf-8");
      res.status(200).send(exported.body);
      return;
    }

    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="${exported.filename}"`);
    res.status(200).send(exported.body);
  });

  return router;
}
