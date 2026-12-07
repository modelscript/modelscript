// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Federated Encyclopedia Wiki, Cross-Space Transclusion, Quality Firewall & Q&A Distillation API.
 *
 * Mounted at `/api/v1/wiki`.
 */

import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import fs from "node:fs";
import type { LibraryDatabase, SpaceRecord } from "../database.js";
import { optionalAuth, requireAuth } from "../middleware/auth-middleware.js";
import type {
  CorpusSplit,
  WikiArticleRecord,
  WikiEditProposalResult,
  WikiTier,
} from "../services/encyclopedia-types.js";
import { recordProvenanceNode } from "../services/provenance-attribution.js";
import { runWikiQualityFirewall } from "../services/wiki-ci.js";
import { commitWikiProposalToSpaceBranch } from "../services/wiki-git-sync.js";
import {
  buildVirtualStubArticle,
  extractMarkdownSection,
  getWikiArticleBySlug,
  indexWikiArticle,
  parseTransclusionDirectives,
  resolveArticleTransclusions,
  resolveMarkdownTransclusions,
  slugifyHeading,
} from "../services/wiki-transclusion.js";
import { publicErrorMessage } from "../util/http-error.js";
import {
  canUserFileSpaceIssue,
  createSpaceIssueWithProvenance,
  normalizeIssueSeverity,
} from "./spaces/issues-and-jira.js";
import { isCallerAdmin } from "./spaces/space-helpers.js";

function parseSpaceLookup(database: LibraryDatabase, ref: string | null | undefined): SpaceRecord | null {
  if (!ref || typeof ref !== "string") return null;
  const trimmed = ref.trim();
  if (!trimmed) return null;
  try {
    const byId = database.getSpaceById(trimmed);
    if (byId) return byId;

    const clean = trimmed.replace(/^@/, "");
    const slashIdx = clean.indexOf("/");
    if (slashIdx > 0 && slashIdx < clean.length - 1) {
      const ns = clean.slice(0, slashIdx).trim();
      const slug = clean.slice(slashIdx + 1).trim();
      return database.getSpaceByNamespaceAndSlug(ns, slug);
    }
  } catch {
    return null;
  }
  return null;
}

function resolveArticleSpace(database: LibraryDatabase, article: WikiArticleRecord): SpaceRecord | null {
  return (
    parseSpaceLookup(database, article.spaceId) ??
    (article.spaceNamespace && article.spaceSlug
      ? parseSpaceLookup(database, `@${article.spaceNamespace}/${article.spaceSlug}`)
      : null)
  );
}

function resolveTranscludedSectionTarget(
  database: LibraryDatabase,
  hostArticle: WikiArticleRecord,
  sectionAnchor: string,
): { space: SpaceRecord | null; slug: string; filePath: string } | null {
  const normalizedAnchor = slugifyHeading(sectionAnchor.replace(/^#/, ""));
  const directives = parseTransclusionDirectives(hostArticle.bodyMd);
  for (const d of directives) {
    if (d.kind === "wiki") {
      const targetArt = getWikiArticleBySlug(database, d.ref);
      if (!targetArt) continue;
      const anchorMatches =
        (d.anchor && slugifyHeading(d.anchor) === normalizedAnchor) ||
        extractMarkdownSection(targetArt.bodyMd, normalizedAnchor) !== null;
      if (anchorMatches) {
        return {
          slug: targetArt.slug,
          filePath: targetArt.filePath,
          space: resolveArticleSpace(database, targetArt),
        };
      }
    } else if (d.kind === "pkg") {
      const pkgRow = database.db.prepare(`SELECT space_id, readme_filename FROM packages WHERE name = ?`).get(d.ref) as
        Record<string, unknown> | undefined;
      if (pkgRow?.["space_id"]) {
        return {
          slug: hostArticle.slug,
          filePath: String(pkgRow["readme_filename"] ?? "README.md"),
          space: parseSpaceLookup(database, String(pkgRow["space_id"])),
        };
      }
    }
  }
  return null;
}

function resolveTransclusionTargetSpace(database: LibraryDatabase, rawRef: string): SpaceRecord | null {
  const trimmed = rawRef.trim();
  if (!trimmed) return null;

  const directives = parseTransclusionDirectives(trimmed);
  const firstDirective = directives[0];
  if (firstDirective) {
    if (firstDirective.kind === "wiki") {
      const targetArt = getWikiArticleBySlug(database, firstDirective.ref);
      return targetArt ? resolveArticleSpace(database, targetArt) : null;
    }
    if (firstDirective.kind === "pkg") {
      const pkgRow = database.db.prepare(`SELECT space_id FROM packages WHERE name = ?`).get(firstDirective.ref) as
        Record<string, unknown> | undefined;
      return pkgRow?.["space_id"] ? parseSpaceLookup(database, String(pkgRow["space_id"])) : null;
    }
  }

  const pipeIdx = trimmed.indexOf("|");
  const withoutPipe = (pipeIdx >= 0 ? trimmed.slice(0, pipeIdx) : trimmed).trim();

  if (withoutPipe.startsWith("pkg:")) {
    const pkgName = withoutPipe.slice(4).split("#")[0]!.trim();
    const pkgRow = database.db.prepare(`SELECT space_id FROM packages WHERE name = ?`).get(pkgName) as
      Record<string, unknown> | undefined;
    return pkgRow?.["space_id"] ? parseSpaceLookup(database, String(pkgRow["space_id"])) : null;
  }

  const cleanWikiRef = (withoutPipe.startsWith("wiki:") ? withoutPipe.slice(5) : withoutPipe)
    .split("#")[0]!
    .split("@")[0]!
    .trim();

  const targetArt = getWikiArticleBySlug(database, cleanWikiRef);
  if (targetArt) {
    return resolveArticleSpace(database, targetArt);
  }

  return parseSpaceLookup(database, cleanWikiRef);
}

function getBacklinksForSlug(database: LibraryDatabase, slug: string): Array<Record<string, unknown>> {
  const rows = database.db
    .prepare(
      `SELECT t.id, t.host_slug, t.directive_raw, t.target_kind, t.target_ref, t.target_anchor,
              t.status, t.updated_at, a.title AS host_title, a.domain AS host_domain,
              a.split AS host_split, a.tier AS host_tier
       FROM wiki_transclusions t
       LEFT JOIN wiki_articles a ON a.slug = t.host_slug
       WHERE t.target_kind = 'wiki' AND t.target_ref = ?
       ORDER BY t.updated_at DESC`,
    )
    .all(slug) as Array<Record<string, unknown>>;

  return rows.map((r) => ({
    id: Number(r["id"]),
    hostSlug: String(r["host_slug"]),
    hostTitle: r["host_title"] ? String(r["host_title"]) : null,
    hostDomain: r["host_domain"] ? String(r["host_domain"]) : null,
    hostSplit: r["host_split"] ? String(r["host_split"]) : null,
    hostTier: r["host_tier"] ? String(r["host_tier"]) : null,
    directiveRaw: String(r["directive_raw"]),
    targetKind: String(r["target_kind"]),
    targetRef: String(r["target_ref"]),
    targetAnchor: r["target_anchor"] ? String(r["target_anchor"]) : null,
    status: String(r["status"]),
    updatedAt: String(r["updated_at"]),
  }));
}

function mapArticleSummary(row: Record<string, unknown>): Omit<WikiArticleRecord, "bodyMd"> & { bodyMd?: string } {
  let citations: string[] = [];
  try {
    const parsed = JSON.parse(String(row["citations_json"] ?? "[]"));
    if (Array.isArray(parsed)) citations = parsed.map((c) => String(c));
  } catch {
    citations = [];
  }

  return {
    slug: String(row["slug"]),
    spaceId: row["space_id"] !== null && row["space_id"] !== undefined ? String(row["space_id"]) : null,
    spaceNamespace:
      row["space_namespace"] !== null && row["space_namespace"] !== undefined ? String(row["space_namespace"]) : null,
    spaceSlug: row["space_slug"] !== null && row["space_slug"] !== undefined ? String(row["space_slug"]) : null,
    filePath: String(row["file_path"] ?? ""),
    commitSha: String(row["commit_sha"] ?? ""),
    title: String(row["title"] ?? ""),
    summary: row["summary"] !== null && row["summary"] !== undefined ? String(row["summary"]) : null,
    domain: String(row["domain"] ?? "general"),
    split: String(row["split"] ?? "pretrain") as CorpusSplit,
    tier: String(row["tier"] ?? "draft") as WikiTier,
    license: String(row["license"] ?? "CC-BY-SA-4.0"),
    tokenCount: Number(row["token_count"] ?? 0),
    densityScore: Number(row["density_score"] ?? 0),
    contentSha256: String(row["content_sha256"] ?? ""),
    citations,
    isAiAssisted: Boolean(Number(row["is_ai_assisted"] ?? 0)),
    updatedAt: String(row["updated_at"] ?? ""),
  };
}

function handleGetWikiArticle(
  database: LibraryDatabase,
  domain: string,
  subSlug: string,
  req: Request,
  res: Response,
): void {
  const fullSlug = `${domain}/${subSlug}`;
  const modeParam = typeof req.query["mode"] === "string" ? req.query["mode"] : "living";
  const mode: "living" | "pinned" = modeParam === "pinned" ? "pinned" : "living";

  const existing = getWikiArticleBySlug(database, fullSlug);
  const backlinks = getBacklinksForSlug(database, fullSlug);
  const qaCountRow = database.db.prepare(`SELECT COUNT(*) AS cnt FROM qa_threads WHERE wiki_slug = ?`).get(fullSlug) as
    { cnt: number } | undefined;
  const qaCount = Number(qaCountRow?.cnt ?? 0);

  if (existing) {
    const resolved = resolveArticleTransclusions(database, fullSlug, { mode });
    const rlvrRefs = resolved.blocks.filter((b) => b.directive.kind === "rlvr").map((b) => b.directive.ref);
    let rlvrCount = rlvrRefs.length;
    if (rlvrRefs.length > 0) {
      const placeholders = rlvrRefs.map(() => "?").join(", ");
      const rlvrRow = database.db
        .prepare(`SELECT COUNT(*) AS cnt FROM rlvr_leaderboard_entries WHERE env_id IN (${placeholders})`)
        .get(...rlvrRefs) as { cnt: number } | undefined;
      rlvrCount = Number(rlvrRow?.cnt ?? rlvrRefs.length);
    }

    res.json({
      article: existing,
      resolvedMd: resolved.resolvedMd,
      blocks: resolved.blocks,
      lockEntries: resolved.lockEntries,
      brokenCount: resolved.brokenCount,
      backlinks,
      qaCount,
      rlvrCount,
      isVirtual: false,
    });
    return;
  }

  const stub = buildVirtualStubArticle(database, domain, subSlug);
  const resolved = resolveMarkdownTransclusions(database, stub.bodyMd, {
    mode,
    stack: [stub.slug],
    hostSplit: stub.split,
  });

  const topicTerm = (subSlug.split("/").pop() ?? subSlug).replace(/[-_]+/g, " ").trim().toLowerCase();
  const rlvrLike = `%${topicTerm}%`;
  const rlvrRow = database.db
    .prepare(`SELECT COUNT(*) AS cnt FROM rlvr_leaderboard_entries WHERE LOWER(env_id) = ? OR LOWER(env_id) LIKE ?`)
    .get(subSlug.toLowerCase(), rlvrLike) as { cnt: number } | undefined;

  res.json({
    article: stub,
    resolvedMd: resolved.resolvedMd,
    blocks: resolved.blocks,
    lockEntries: resolved.lockEntries,
    brokenCount: resolved.brokenCount,
    backlinks,
    qaCount,
    rlvrCount: Number(rlvrRow?.cnt ?? 0),
    isVirtual: true,
  });
}

export function wikiRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  // ── GET / : List/search wiki articles + unresolved redlinks ──────────────
  router.get("/", optionalAuth, (req: Request, res: Response): void => {
    try {
      const domain = typeof req.query["domain"] === "string" ? req.query["domain"].trim() : undefined;
      const tier = typeof req.query["tier"] === "string" ? req.query["tier"].trim() : undefined;
      const split = typeof req.query["split"] === "string" ? req.query["split"].trim() : undefined;
      const q = typeof req.query["q"] === "string" ? req.query["q"].trim().toLowerCase() : undefined;
      const rawLimit = Number(req.query["limit"] ?? 50);
      const rawOffset = Number(req.query["offset"] ?? 0);
      const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, Math.floor(rawLimit)) : 50;
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;

      const conds: string[] = [];
      const args: unknown[] = [];

      if (domain) {
        conds.push(`domain = ?`);
        args.push(domain);
      }
      if (tier) {
        conds.push(`tier = ?`);
        args.push(tier);
      }
      if (split) {
        conds.push(`split = ?`);
        args.push(split);
      }
      if (q) {
        conds.push(
          `(LOWER(slug) LIKE ? OR LOWER(title) LIKE ? OR LOWER(COALESCE(summary, '')) LIKE ? OR LOWER(body_md) LIKE ?)`,
        );
        const like = `%${q}%`;
        args.push(like, like, like, like);
      }

      const whereSql = conds.length > 0 ? `WHERE ${conds.join(" AND ")}` : "";
      const totalRow = database.db.prepare(`SELECT COUNT(*) AS total FROM wiki_articles ${whereSql}`).get(...args) as
        { total: number } | undefined;

      const rows = database.db
        .prepare(`SELECT * FROM wiki_articles ${whereSql} ORDER BY updated_at DESC, slug ASC LIMIT ? OFFSET ?`)
        .all(...args, limit, offset) as Array<Record<string, unknown>>;

      const redlinkRows = database.db
        .prepare(
          `SELECT target_ref, host_slug, directive_raw, target_anchor, updated_at
           FROM wiki_transclusions
           WHERE target_kind = 'wiki' AND status = 'missing_target'
           ORDER BY updated_at DESC
           LIMIT 100`,
        )
        .all() as Array<Record<string, unknown>>;

      const redlinks = redlinkRows.map((r) => ({
        targetRef: String(r["target_ref"]),
        hostSlug: String(r["host_slug"]),
        directiveRaw: String(r["directive_raw"]),
        targetAnchor: r["target_anchor"] ? String(r["target_anchor"]) : null,
        updatedAt: String(r["updated_at"]),
      }));

      res.json({
        articles: rows.map(mapArticleSummary),
        total: Number(totalRow?.total ?? 0),
        limit,
        offset,
        redlinks,
      });
    } catch (err) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to list wiki articles") });
    }
  });

  // ── POST /index : Index or upsert a wiki article ─────────────────────────
  router.post("/index", requireAuth, (req: Request, res: Response): void => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const slug = typeof body["slug"] === "string" ? body["slug"].trim() : "";
      const bodyMd = typeof body["bodyMd"] === "string" ? body["bodyMd"] : "";

      if (!slug || !bodyMd) {
        res.status(400).json({ error: "Both 'slug' and 'bodyMd' are required" });
        return;
      }

      const result = indexWikiArticle(database, {
        slug,
        title: typeof body["title"] === "string" ? body["title"] : undefined,
        summary: typeof body["summary"] === "string" ? body["summary"] : undefined,
        domain: typeof body["domain"] === "string" ? body["domain"] : undefined,
        spaceId: typeof body["spaceId"] === "string" ? body["spaceId"] : undefined,
        spaceNamespace: typeof body["spaceNamespace"] === "string" ? body["spaceNamespace"] : undefined,
        spaceSlug: typeof body["spaceSlug"] === "string" ? body["spaceSlug"] : undefined,
        filePath: typeof body["filePath"] === "string" ? body["filePath"] : undefined,
        commitSha: typeof body["commitSha"] === "string" ? body["commitSha"] : undefined,
        bodyMd,
        split: typeof body["split"] === "string" ? (body["split"] as CorpusSplit) : undefined,
        tier: typeof body["tier"] === "string" ? (body["tier"] as WikiTier) : undefined,
        license: typeof body["license"] === "string" ? body["license"] : undefined,
        citations: Array.isArray(body["citations"]) ? body["citations"].map(String) : undefined,
        isAiAssisted: typeof body["isAiAssisted"] === "boolean" ? body["isAiAssisted"] : undefined,
      });

      res.status(201).json(result);
    } catch (err) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to index wiki article") });
    }
  });

  // ── POST /propose-edit : Quality Firewall + Owning Space ECO Routing ─────
  router.post("/propose-edit", requireAuth, (req: Request, res: Response): void => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const targetSlug = typeof body["targetSlug"] === "string" ? body["targetSlug"].trim() : "";
      const bodyMd = typeof body["bodyMd"] === "string" ? body["bodyMd"] : "";
      const targetSpaceInput = typeof body["targetSpace"] === "string" ? body["targetSpace"].trim() : undefined;
      const targetPathInput = typeof body["targetPath"] === "string" ? body["targetPath"].trim() : undefined;
      const sectionAnchor = typeof body["sectionAnchor"] === "string" ? body["sectionAnchor"].trim() : undefined;
      const titleInput = typeof body["title"] === "string" ? body["title"].trim() : undefined;
      const summaryInput = typeof body["summary"] === "string" ? body["summary"].trim() : undefined;
      const splitInput = typeof body["split"] === "string" ? (body["split"] as CorpusSplit) : undefined;
      const citations = Array.isArray(body["citations"]) ? body["citations"].map(String) : undefined;

      if (!targetSlug || !bodyMd) {
        res.status(400).json({ error: "Both 'targetSlug' and 'bodyMd' are required" });
        return;
      }

      const hostArticle = getWikiArticleBySlug(database, targetSlug);
      let owningSpace: SpaceRecord | null = null;
      let routedFilePath = targetPathInput || hostArticle?.filePath || `wiki/${targetSlug}.md`;
      let routedTargetSlug = targetSlug;

      // If editing a transcluded section, route edit to the transcluded block's owning Space
      if (sectionAnchor && hostArticle) {
        const transcluded = resolveTranscludedSectionTarget(database, hostArticle, sectionAnchor);
        if (transcluded) {
          routedTargetSlug = transcluded.slug;
          routedFilePath = targetPathInput || transcluded.filePath;
          owningSpace = transcluded.space;
        }
      }

      if (!owningSpace && targetSpaceInput) {
        owningSpace = parseSpaceLookup(database, targetSpaceInput);
      }
      if (!owningSpace && hostArticle) {
        owningSpace = resolveArticleSpace(database, hostArticle);
      }

      const effectiveSplit: CorpusSplit = splitInput ?? hostArticle?.split ?? "pretrain";
      const firewall = runWikiQualityFirewall(database, {
        slug: routedTargetSlug,
        split: effectiveSplit,
        bodyMd,
        citations,
      });

      const routedSpace = owningSpace
        ? `@${owningSpace.owner_namespace}/${owningSpace.slug}`
        : (targetSpaceInput ?? null);
      const safeSlugPart = routedTargetSlug.replace(/[^a-zA-Z0-9/_-]+/g, "-").replace(/^\/+|\/+$/g, "");
      const branchName = `wiki/${safeSlugPart}-${Date.now().toString(36)}`;

      if (!firewall.passed) {
        const blockedResult: WikiEditProposalResult = {
          routedSpace,
          routedFilePath,
          branchName,
          ecoId: null,
          ecoNumber: null,
          firewall,
          status: "firewall_blocked",
        };
        res.status(422).json(blockedResult);
        return;
      }

      if (owningSpace) {
        let gitCommitSha: string | null = null;
        const usePrimaryDocs =
          (owningSpace.settings as Record<string, unknown> | undefined)?.["docsStorage"] === "primary";
        const isDocOrWikiPath = /^(?:docs|wiki)\//i.test(routedFilePath);
        const targetRepoPath =
          !usePrimaryDocs &&
          isDocOrWikiPath &&
          owningSpace.meta_git_repo_path &&
          fs.existsSync(owningSpace.meta_git_repo_path)
            ? owningSpace.meta_git_repo_path
            : owningSpace.git_repo_path;
        if (targetRepoPath && fs.existsSync(targetRepoPath)) {
          try {
            const authorName = req.user?.username || `user-${req.user?.id ?? 0}`;
            const commit = commitWikiProposalToSpaceBranch({
              repoPath: targetRepoPath,
              baseBranch: owningSpace.default_branch || "main",
              branchName,
              filePath: routedFilePath,
              content: bodyMd,
              authorName,
              authorEmail: `${authorName}@users.modelscript.local`,
              commitMessage: titleInput || `Wiki Edit: ${routedTargetSlug}`,
            });
            gitCommitSha = commit.commitSha;
          } catch {
            // Bare Git commit is best-effort if the space vault has not been initialized yet
          }
        }
        try {
          recordProvenanceNode(database, {
            nodeKind: "source-commit",
            refId: gitCommitSha || `${owningSpace.id}:${branchName}:${routedFilePath}`,
            authorUserId: req.user?.id ?? null,
          });
        } catch {
          // Provenance attribution is non-blocking
        }
        try {
          const ecoTitle = titleInput || `Wiki Edit: ${routedTargetSlug}`;
          const ecoDesc =
            summaryInput ||
            `Proposed wiki update for \`${routedTargetSlug}\` (${routedFilePath}). Quality Firewall passed (tokens=${firewall.tokenCount}, density=${firewall.densityScore}).`;
          const eco = database.createSpaceEcoProposal({
            spaceId: owningSpace.id,
            title: ecoTitle,
            description: ecoDesc,
            severity: "standard",
            sourceBranch: branchName,
            targetBranch: owningSpace.default_branch || "main",
            authorId: req.user!.id,
            impactedModels: [routedFilePath],
          });

          const ecoResult: WikiEditProposalResult = {
            routedSpace,
            routedFilePath,
            branchName: eco.source_branch,
            ecoId: eco.id,
            ecoNumber: eco.eco_number,
            firewall,
            status: "eco_opened",
          };
          res.status(201).json(ecoResult);
          return;
        } catch {
          // Fall back to staged draft if ECO creation fails (e.g. external/unseeded author constraint)
        }
      }

      const stagedResult: WikiEditProposalResult = {
        routedSpace,
        routedFilePath,
        branchName,
        ecoId: null,
        ecoNumber: null,
        firewall,
        status: "staged_draft",
      };
      res.status(201).json(stagedResult);
    } catch (err) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to process wiki edit proposal") });
    }
  });

  // ── POST /report-issue : Route Wiki / Transclusion Feedback to Owning Space ─
  router.post("/report-issue", requireAuth, (req: Request, res: Response): void => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const slug = typeof body["slug"] === "string" ? body["slug"].trim() : "";
      const title = typeof body["title"] === "string" ? body["title"].trim() : "";
      const description = typeof body["description"] === "string" ? body["description"].trim() : "";
      const transclusionRef = typeof body["transclusionRef"] === "string" ? body["transclusionRef"].trim() : "";
      const sectionAnchor = typeof body["sectionAnchor"] === "string" ? body["sectionAnchor"].trim() : "";

      if (!slug || !title) {
        res.status(400).json({ error: "Both 'slug' and 'title' are required" });
        return;
      }

      let owningSpace: SpaceRecord | null = null;
      if (transclusionRef) {
        owningSpace = resolveTransclusionTargetSpace(database, transclusionRef);
      } else {
        const hostArticle = getWikiArticleBySlug(database, slug);
        if (!hostArticle) {
          res.status(404).json({ error: `Wiki article '${slug}' not found` });
          return;
        }
        if (sectionAnchor) {
          const transcluded = resolveTranscludedSectionTarget(database, hostArticle, sectionAnchor);
          if (transcluded?.space) {
            owningSpace = transcluded.space;
          }
        }
        if (!owningSpace) {
          owningSpace = resolveArticleSpace(database, hostArticle);
        }
      }

      if (!owningSpace) {
        res.status(404).json({ error: "Could not resolve an owning Space for this wiki article or transclusion" });
        return;
      }

      if (!canUserFileSpaceIssue(database, owningSpace, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have permission to report issues to this Space" });
        return;
      }

      const sourceUrl = `/wiki/${encodeURIComponent(slug)}${
        sectionAnchor ? `#${encodeURIComponent(sectionAnchor)}` : ""
      }`;

      const issue = createSpaceIssueWithProvenance(database, {
        spaceId: owningSpace.id,
        title,
        description,
        severity: normalizeIssueSeverity(body["severity"]),
        authorId: req.user!.id,
        labels: transclusionRef ? ["from-transclusion"] : ["from-wiki"],
        sourceType: transclusionRef ? "transclusion" : "wiki",
        sourceRefId: slug,
        sourceUrl,
        sourceExcerpt: description.slice(0, 500),
      });

      res.status(201).json({
        issue,
        space: {
          id: owningSpace.id,
          namespace: owningSpace.owner_namespace,
          slug: owningSpace.slug,
        },
      });
    } catch (err) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to report wiki issue") });
    }
  });

  // ── POST /distill-qa : Synthesize a clean Wiki section patch from Q&A ────
  router.post("/distill-qa", requireAuth, (req: Request, res: Response): void => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const qaThreadId = typeof body["qaThreadId"] === "string" ? body["qaThreadId"].trim() : "";
      if (!qaThreadId) {
        res.status(400).json({ error: "'qaThreadId' is required" });
        return;
      }

      const thread = database.db.prepare(`SELECT * FROM qa_threads WHERE id = ?`).get(qaThreadId) as
        Record<string, unknown> | undefined;
      if (!thread) {
        res.status(404).json({ error: `Q&A thread '${qaThreadId}' not found` });
        return;
      }

      const acceptedId = thread["accepted_answer_id"] ? String(thread["accepted_answer_id"]) : null;
      const acceptedAnswer = (
        acceptedId
          ? database.db.prepare(`SELECT * FROM qa_answers WHERE id = ?`).get(acceptedId)
          : database.db
              .prepare(
                `SELECT * FROM qa_answers WHERE thread_id = ? ORDER BY is_accepted DESC, is_compiler_verified DESC, upvotes DESC LIMIT 1`,
              )
              .get(qaThreadId)
      ) as Record<string, unknown> | undefined;

      const branches = database.db
        .prepare(
          `SELECT * FROM qa_branches WHERE thread_id = ? AND outcome IN ('verified_solution', 'pitfall_negative') ORDER BY upvotes DESC`,
        )
        .all(qaThreadId) as Array<Record<string, unknown>>;

      const threadTitle = String(thread["title"] ?? qaThreadId);
      const threadDomain =
        (typeof body["domain"] === "string" && body["domain"].trim()) || String(thread["domain"] ?? "general");
      const targetSlug =
        (typeof body["targetSlug"] === "string" && body["targetSlug"].trim()) ||
        (thread["wiki_slug"] ? String(thread["wiki_slug"]) : `${threadDomain}/${qaThreadId}`);
      const dialect = String(thread["dialect"] ?? "modelica");
      const threadSplit = String(thread["split"] ?? "sft") as CorpusSplit;

      const lines: string[] = [`## ${threadTitle}`, "", String(thread["body_md"] ?? "").trim()];

      if (thread["mre_code"]) {
        lines.push(
          "",
          "### Minimal Reproducible Example",
          "",
          `\`\`\`${dialect}`,
          String(thread["mre_code"]).trim(),
          "```",
        );
      }

      if (acceptedAnswer) {
        lines.push("", "### Verified Resolution", "", String(acceptedAnswer["body_md"] ?? "").trim());
        if (acceptedAnswer["code_patch"]) {
          lines.push("", `\`\`\`${dialect}`, String(acceptedAnswer["code_patch"]).trim(), "```");
        }
      }

      const verifiedBranches = branches.filter((b) => String(b["outcome"]) === "verified_solution");
      const pitfallBranches = branches.filter((b) => String(b["outcome"]) === "pitfall_negative");

      if (verifiedBranches.length > 0) {
        lines.push("", "### Verified Edge Cases");
        for (const br of verifiedBranches) {
          lines.push("", `#### ${String(br["branch_title"])}`, String(br["answer_md"] ?? "").trim());
          if (br["code_patch"]) {
            lines.push("", `\`\`\`${dialect}`, String(br["code_patch"]).trim(), "```");
          }
        }
      }

      if (pitfallBranches.length > 0) {
        lines.push("", "### Common Pitfalls to Avoid");
        for (const br of pitfallBranches) {
          lines.push("", `- **${String(br["branch_title"])}**: ${String(br["answer_md"] ?? "").trim()}`);
        }
      }

      lines.push("", `![[sft:${qaThreadId}]]`, "", `[[cite:qa:${qaThreadId}]]`);
      const patchMd = lines.join("\n").trim();

      res.json({
        qaThreadId,
        targetSlug,
        domain: threadDomain,
        title: threadTitle,
        split: threadSplit,
        patchMd,
        citations: [`qa:${qaThreadId}`],
        acceptedAnswerId: acceptedAnswer ? String(acceptedAnswer["id"]) : null,
        verifiedBranchCount: verifiedBranches.length,
        pitfallBranchCount: pitfallBranches.length,
      });
    } catch (err) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to distill Q&A thread") });
    }
  });

  // ── GET /:domain/:slug/backlinks : Incoming transclusions ────────────────
  router.get("/:domain/:slug/backlinks", optionalAuth, (req: Request, res: Response): void => {
    try {
      const domain = String(req.params["domain"] ?? "").trim();
      const slug = String(req.params["slug"] ?? "").trim();
      const fullSlug = `${domain}/${slug}`;
      const backlinks = getBacklinksForSlug(database, fullSlug);
      res.json({ slug: fullSlug, backlinks, count: backlinks.length });
    } catch (err) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to load wiki backlinks") });
    }
  });

  // ── GET /:domain/:slug : Resolve article or virtual stub ─────────────────
  router.get("/:domain/:slug", optionalAuth, (req: Request, res: Response): void => {
    try {
      const domain = String(req.params["domain"] ?? "").trim();
      const subSlug = String(req.params["slug"] ?? "").trim();
      handleGetWikiArticle(database, domain, subSlug, req, res);
    } catch (err) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to resolve wiki article") });
    }
  });

  // ── Wildcard multi-segment slug support (Express 5 /*splat) ──────────────
  router.get("/:domain/*slugParts", optionalAuth, (req: Request, res: Response): void => {
    try {
      const domain = String(req.params["domain"] ?? "").trim();
      const rawParts = req.params["slugParts"];
      const parts = Array.isArray(rawParts)
        ? rawParts.map(String).filter(Boolean)
        : typeof rawParts === "string"
          ? rawParts.split("/").filter(Boolean)
          : [];
      if (parts.length === 0) {
        res.status(404).json({ error: "Wiki slug is required" });
        return;
      }
      if (parts.length >= 2 && parts[parts.length - 1] === "backlinks") {
        const subSlug = parts.slice(0, -1).join("/");
        const fullSlug = `${domain}/${subSlug}`;
        const backlinks = getBacklinksForSlug(database, fullSlug);
        res.json({ slug: fullSlug, backlinks, count: backlinks.length });
        return;
      }
      handleGetWikiArticle(database, domain, parts.join("/"), req, res);
    } catch (err) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to resolve wiki article") });
    }
  });

  return router;
}
