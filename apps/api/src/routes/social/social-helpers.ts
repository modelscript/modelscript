// SPDX-License-Identifier: AGPL-3.0-or-later

import type { NextFunction, Request, RequestHandler, Response } from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { LibraryDatabase, PostVisibility } from "../../database.js";
import { FEATURE_FLAGS, getLanguageFeatureFlagKey } from "../../feature-flags.js";
import { requireTokenScope } from "../../middleware/auth-middleware.js";
import { pregenerateServerSvgThumbnail } from "../../services/artifact-preprocessor.js";
import { getOrCreateDiskAnnService } from "../../services/diskann-memory.js";
import type { FeatureFlagService } from "../../services/feature-flag-service.js";
import type { FederationWorker } from "../../services/federation-worker.js";
import { attachPostProofToNote } from "../../services/git-sync/federation-signing.js";
import { logger } from "../../util/logger.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import { assertSafePublicUrl, safePublicFetch } from "../../util/ssrf.js";
import { isFederationDisabled } from "../../util/tier-presets.js";

export { requireTokenScope };

export const requireSocialWriteScope = requireTokenScope("social:write");

export function isEmailVerificationEnforcedForSocialWrites(): boolean {
  if (isPublicDbModeEnabled()) return false;
  const flag = process.env["REQUIRE_EMAIL_VERIFICATION_FOR_WRITES"];
  if (flag === "false" || flag === "0") return false;
  return true;
}

export function requireVerifiedEmailForSocialWrite(database: LibraryDatabase): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!isEmailVerificationEnforcedForSocialWrites() || !req.user) {
      next();
      return;
    }
    const user = database.getUserById(req.user.id);
    if (!user) {
      res.status(401).json({ error: "Authentication required" });
      return;
    }
    const accountType = user.account_type || "user";
    if (accountType === "bot" || accountType === "community_federated" || accountType === "remote") {
      next();
      return;
    }
    // OAuth-provisioned accounts without local password & not pending verification do not go through email token flow
    if (!user.password_hash && user.status !== "pending_verification") {
      next();
      return;
    }
    if (user.email_verified === 0) {
      res.status(403).json({
        error: "Email verification required before posting or engaging. Please verify your email address.",
        code: "EMAIL_VERIFICATION_REQUIRED",
      });
      return;
    }
    next();
  };
}

export const SOCIAL_POST_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number" as "number" | "string", required: true },
    id_str: { type: "string" },
    author_id: { type: "number", required: true },
    content: { type: "string", required: true, nullable: true },
    artifact_view_id: { type: "number" as "number" | "string", nullable: true },
    reply_to_id: { type: "number" as "number" | "string", nullable: true },
    quote_post_id: { type: "number" as "number" | "string", nullable: true },
    repost_of_id: { type: "number" as "number" | "string", nullable: true },
    view_count: { type: "number" },
    ap_id: { type: "string", nullable: true },
    url: { type: "string", nullable: true },
    metadata: { type: "object", nullable: true, properties: {}, additionalProperties: true },
    visibility: { type: "string" },
    reply_visibility: { type: "string" },
    is_silenced: { type: "number" },
    is_sensitive: { type: "boolean" as "boolean" | "number" },
    content_warning: { type: "string", nullable: true },
    created_at: { type: "string", required: true },
    updated_at: { type: "string" },
    username: { type: "string" },
    display_name: { type: "string", nullable: true },
    avatar_url: { type: "string", nullable: true },
    account_type: { type: "string" },
    signing_verified: { type: "boolean" as "boolean" | "number" },
    like_count: { type: "number" },
    reply_count: { type: "number" },
    repost_count: { type: "number" },
    bookmark_count: { type: "number" },
    liked: { type: "boolean" as "boolean" | "number" },
    reposted: { type: "boolean" as "boolean" | "number" },
    bookmarked: { type: "boolean" as "boolean" | "number" },
    total_score: { type: "number" },
    diversity_score: { type: "number" },
    engagement_score: { type: "number" },
    client_signature: { type: "string" },
    key_id_string: { type: "string" },
    title: { type: "string", nullable: true },
    thumbnail_url: { type: "string", nullable: true },
  },
} as const;

export const SOCIAL_TRENDING_TOPIC_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    concept: { type: "string", required: true },
    location: { type: "string", nullable: true },
    display_name: { type: "string", required: true },
    current_score: { type: "number", required: true },
    last_updated_at: { type: "string", required: true },
    real_score: { type: "number", required: true },
    post_count: { type: "number", required: true },
    unique_authors: { type: "number" },
  },
} as const;

export const SOCIAL_NOTIFICATION_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    user_id: { type: "number", required: true },
    actor_id: { type: "number", required: true },
    type: { type: "string", required: true },
    post_id: { type: "number" as "number" | "string", required: true, nullable: true },
    metadata: { type: "object" as "object" | "string", required: true, nullable: true },
    read: { type: "number", required: true },
    archived: { type: "number" },
    starred: { type: "number" },
    created_at: { type: "string", required: true },
    actor_username: { type: "string" },
    actor_display_name: { type: "string", nullable: true },
    actor_avatar_url: { type: "string", nullable: true },
    post_content: { type: "string", nullable: true },
    post_artifact_config: { type: "string", nullable: true },
    post_artifact_type: { type: "string", nullable: true },
  },
} as const;

export const ARTIFACT_DIRECTIVE_RE = /::artifact(?:\[([^[\]\r\n]*)\])?\{([^{}\r\n]*)\}/g;
export const MENTION_EXTRACT_RE = /(?:^|\s)@([a-zA-Z0-9_.-]+(?:@[a-zA-Z0-9_.-]+)?)/g;
export const BOT_USER_AGENT_RE = /bot|spider|crawl|facebookexternalhit|whatsapp|slackbot|discordbot|twitterbot/i;

export type NormalizedNotebookCell =
  | { id: string; type: "markdown"; content: string }
  | {
      id: string;
      type: "artifact";
      artifactId: number | string;
      title?: string | undefined;
      caption?: string | undefined;
    };

export interface RawNotebookCell {
  id?: string | undefined;
  type?: string | undefined;
  content?: unknown;
  artifactId?: unknown;
  title?: unknown;
  caption?: unknown;
}

export interface RawNotebookInput {
  isNotebook?: boolean | undefined;
  title?: unknown;
  summary?: unknown;
  difficulty?: unknown;
  series?: unknown;
  seriesPart?: unknown;
  dialect?: unknown;
  companionRepo?: unknown;
  topics?: unknown;
  estimatedReadMinutes?: unknown;
  cells?: RawNotebookCell[] | undefined;
}

export interface NotebookMeta {
  isNotebook: boolean;
  title?: string | undefined;
  summary?: string | undefined;
  difficulty?: string | undefined;
  series?: string | undefined;
  seriesPart?: number | undefined;
  dialect?: string | undefined;
  companionRepo?: string | undefined;
  topics?: string[] | undefined;
  estimatedReadMinutes?: number | undefined;
  cells: NormalizedNotebookCell[];
  artifactIds: (number | string)[];
}

export function createFeedsGuard(featureFlagService?: FeatureFlagService): RequestHandler {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (
      featureFlagService &&
      !featureFlagService.isEnabled("feeds_page", req.user) &&
      !featureFlagService.isEnabled("rss_feeds", req.user)
    ) {
      res.status(404).json({
        error: "Not Found",
        message: "The RSS feeds feature is currently disabled or unavailable in this environment.",
      });
      return;
    }
    next();
  };
}

export function clampLimit(val: unknown, fallback = 20, max = 100): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), max) : fallback;
}

export function clampOffset(val: unknown): number {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

export function escapeHtml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function isMentionedInContent(username: string, content: string): boolean {
  const escaped = username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-zA-Z0-9_.-])@${escaped}(?:[^a-zA-Z0-9_.-]|$)`, "i").test(content);
}

export function isBlockedBetween(database: LibraryDatabase, userIdA: number, userIdB: number): boolean {
  return database.isUserBlocked(userIdA, userIdB) || database.isUserBlocked(userIdB, userIdA);
}

export function extractArtifactDirectiveIds(content: string | null | undefined): string[] {
  if (typeof content !== "string" || !content.includes("::artifact")) return [];
  const ids: string[] = [];
  const seen = new Set<string>();
  ARTIFACT_DIRECTIVE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = ARTIFACT_DIRECTIVE_RE.exec(content)) !== null) {
    const attrStr = match[2] || "";
    const idMatch = attrStr.match(/(?:^|\s)id\s*=\s*["']?([^"'\s}]+)["']?/);
    if (idMatch && idMatch[1] && !seen.has(idMatch[1])) {
      seen.add(idMatch[1]);
      ids.push(idMatch[1]);
    }
  }
  return ids;
}

export function canViewPost(
  database: LibraryDatabase,
  post: {
    visibility?: string | null | undefined;
    author_id?: number | undefined;
    content?: string | null | undefined;
  },
  req: Request,
): boolean {
  const currentUserId = req.user?.id;
  const isAdmin = req.user?.role === "admin" || req.user?.accountType === "admin";
  if (
    !isAdmin &&
    currentUserId &&
    post.author_id &&
    currentUserId !== post.author_id &&
    isBlockedBetween(database, post.author_id, currentUserId)
  ) {
    return false;
  }
  if (!post.visibility || post.visibility === "public" || post.visibility === "unlisted") return true;
  if (isAdmin || (currentUserId !== undefined && currentUserId === post.author_id)) return true;
  if (post.visibility === "followers") {
    return Boolean(currentUserId && post.author_id && database.isFollowing(currentUserId, post.author_id));
  }
  if (post.visibility === "direct") {
    if (!req.user?.username || !post.content) return false;
    return isMentionedInContent(req.user.username, post.content);
  }
  return false;
}

export function canAttachArtifactView(
  database: LibraryDatabase,
  artifactViewId: number | string,
  authorId: number,
  req: Request,
): boolean {
  const artifactRow = database.getArtifactView(artifactViewId);
  if (!artifactRow) return true;
  const artifactOwnerId = artifactRow.creator_id ?? artifactRow.author_id;
  let isPrivateArtifact = false;
  try {
    const cfg =
      typeof artifactRow.view_config === "string"
        ? (JSON.parse(artifactRow.view_config) as Record<string, unknown>)
        : (artifactRow.view_config as Record<string, unknown> | undefined);
    if (
      cfg &&
      (cfg["private"] === true ||
        cfg["visibility"] === "private" ||
        cfg["visibility"] === "direct" ||
        cfg["visibility"] === "followers")
    ) {
      isPrivateArtifact = true;
    }
  } catch {
    // Treat malformed view_config as non-private
  }
  if (
    artifactOwnerId &&
    artifactOwnerId !== authorId &&
    req.user?.role !== "admin" &&
    (isPrivateArtifact || process.env["NODE_ENV"] === "production")
  ) {
    return false;
  }
  return true;
}

/**
 * Best-effort, non-blocking DiskANN auto-indexer for newly created PUBLIC social posts.
 * Strictly skips non-public posts (`followers`, `direct`, `unlisted`, `private`, etc.).
 */
export function indexPublicPostIntoDiskAnnBestEffort(
  database: LibraryDatabase,
  postId: number | string,
  content: string | null | undefined,
  effectiveVisibility: string,
  metadata: Record<string, unknown>,
  notebookDialect?: string | undefined,
  notebookTopics?: string[] | undefined,
): void {
  try {
    if (effectiveVisibility.trim().toLowerCase() !== "public") {
      return;
    }
    if (typeof content !== "string" || !content.trim() || !database.isOpen()) {
      return;
    }

    const rawDialect =
      (typeof metadata["dialect"] === "string" && metadata["dialect"].trim()) ||
      (typeof metadata["language"] === "string" && metadata["language"].trim()) ||
      (typeof notebookDialect === "string" && notebookDialect.trim()) ||
      "markdown";
    const dialect = rawDialect.toLowerCase();

    const metaTags = Array.isArray(metadata["symbolTags"])
      ? (metadata["symbolTags"] as unknown[]).filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      : [];
    const symbolTags =
      metaTags.length > 0
        ? metaTags
        : (notebookTopics ?? []).filter((t) => typeof t === "string" && t.trim().length > 0);

    const chunkPayload = {
      sourceKind: "social-post" as const,
      sourceUri: `social://post/${postId}`,
      dialect,
      content: content.trim(),
      ...(symbolTags.length > 0 ? { symbolTags } : {}),
      formalVerified: false,
      tenantScope: "public" as const,
      orgId: null,
    };

    if (process.env["EMBEDDING_API_URL"]?.trim()) {
      void getOrCreateDiskAnnService(database)
        .upsertChunkAsync(chunkPayload)
        .catch(() => {
          // Best-effort: never fail social post flow
        });
    } else {
      getOrCreateDiskAnnService(database).upsertChunk(chunkPayload);
    }
  } catch {
    // Best-effort auto-indexing: never harm social post creation reliability
  }
}

export function parseNotebookPayload(
  rawContent: string | null | undefined,
  rawNotebook: RawNotebookInput | null | undefined,
  fallbackArtifactId?: number | string,
): {
  effectiveContent: string | null | undefined;
  notebookMeta: NotebookMeta | null;
} {
  const inputCells = Array.isArray(rawNotebook?.cells) ? rawNotebook.cells : null;
  const notebookTitle =
    typeof rawNotebook?.title === "string" && rawNotebook.title.trim() ? rawNotebook.title.trim() : undefined;
  const normalizedTopics: string[] = Array.isArray(rawNotebook?.topics)
    ? Array.from(
        new Set(
          (rawNotebook.topics as unknown[])
            .filter((t): t is string => typeof t === "string")
            .map((t) => t.trim().replace(/\s+/g, " ").toLowerCase().slice(0, 40))
            .filter(Boolean),
        ),
      ).slice(0, 8)
    : [];
  const extraTutorialFields = {
    ...(typeof rawNotebook?.summary === "string" && rawNotebook.summary.trim()
      ? { summary: rawNotebook.summary.trim() }
      : {}),
    ...(typeof rawNotebook?.difficulty === "string" && rawNotebook.difficulty.trim()
      ? { difficulty: rawNotebook.difficulty.trim() }
      : {}),
    ...(typeof rawNotebook?.series === "string" && rawNotebook.series.trim()
      ? { series: rawNotebook.series.trim() }
      : {}),
    ...(Number.isFinite(Number(rawNotebook?.seriesPart)) && Number(rawNotebook?.seriesPart) > 0
      ? { seriesPart: Number(rawNotebook?.seriesPart) }
      : {}),
    ...(typeof rawNotebook?.dialect === "string" && rawNotebook.dialect.trim()
      ? { dialect: rawNotebook.dialect.trim() }
      : {}),
    ...(typeof rawNotebook?.companionRepo === "string" && rawNotebook.companionRepo.trim()
      ? { companionRepo: rawNotebook.companionRepo.trim() }
      : {}),
    ...(normalizedTopics.length > 0 ? { topics: normalizedTopics } : {}),
    ...(Number.isFinite(Number(rawNotebook?.estimatedReadMinutes)) && Number(rawNotebook?.estimatedReadMinutes) > 0
      ? { estimatedReadMinutes: Number(rawNotebook?.estimatedReadMinutes) }
      : {}),
  };

  if (inputCells && inputCells.length > 0) {
    const normalizedCells: NormalizedNotebookCell[] = [];
    const artifactIds: (number | string)[] = [];

    inputCells.forEach((cell: RawNotebookCell, idx: number) => {
      if (cell?.type === "markdown") {
        normalizedCells.push({
          id: cell.id || `md-${idx}`,
          type: "markdown",
          content: typeof cell.content === "string" ? cell.content : "",
        });
      } else if (cell?.type === "artifact" && cell.artifactId != null && String(cell.artifactId).trim() !== "") {
        const aid = String(cell.artifactId);
        normalizedCells.push({
          id: cell.id || `art-${idx}`,
          type: "artifact",
          artifactId: aid,
          ...(cell.title ? { title: String(cell.title) } : {}),
          ...(cell.caption ? { caption: String(cell.caption) } : {}),
        });
        if (!artifactIds.includes(aid)) {
          artifactIds.push(aid);
        }
      }
    });

    let effectiveContent = rawContent;
    if (!effectiveContent || !effectiveContent.trim()) {
      const blocks: string[] = [];
      if (notebookTitle) {
        blocks.push(`# ${notebookTitle}`);
      }
      for (const c of normalizedCells) {
        if (c.type === "markdown" && c.content.trim()) {
          blocks.push(c.content.trim());
        } else if (c.type === "artifact") {
          const label = c.title ? `[${c.title.replace(/\]/g, "")}]` : "";
          const captionAttr = c.caption ? ` caption="${c.caption.replace(/"/g, "'")}"` : "";
          blocks.push(`::artifact${label}{id=${c.artifactId}${captionAttr}}`);
        }
      }
      effectiveContent = blocks.join("\n\n");
    }

    return {
      effectiveContent,
      notebookMeta: {
        isNotebook: Boolean(
          rawNotebook?.isNotebook ?? (normalizedCells.length > 1 || artifactIds.length > 1 || notebookTitle),
        ),
        ...(notebookTitle ? { title: notebookTitle } : {}),
        ...extraTutorialFields,
        cells: normalizedCells,
        artifactIds,
      },
    };
  }

  if (typeof rawContent === "string" && rawContent.includes("::artifact")) {
    ARTIFACT_DIRECTIVE_RE.lastIndex = 0;
    const cells: NormalizedNotebookCell[] = [];
    const artifactIds: (number | string)[] = [];
    let lastIndex = 0;
    let match: RegExpExecArray | null;
    let idx = 0;

    while ((match = ARTIFACT_DIRECTIVE_RE.exec(rawContent)) !== null) {
      const before = rawContent.slice(lastIndex, match.index).trim();
      if (before) {
        cells.push({ id: `md-${idx++}`, type: "markdown", content: before });
      }
      const bracketTitle = match[1]?.trim();
      const attrStr = match[2] || "";
      const idMatch = attrStr.match(/(?:^|\s)id\s*=\s*["']?(\d+)["']?/);
      const captionMatch = attrStr.match(/(?:^|\s)caption\s*=\s*(?:"([^"]*)"|'([^']*)')/);
      if (idMatch && idMatch[1]) {
        const aid = idMatch[1];
        const caption = captionMatch ? (captionMatch[1] ?? captionMatch[2]) : undefined;
        cells.push({
          id: `art-${idx++}`,
          type: "artifact",
          artifactId: aid,
          ...(bracketTitle ? { title: bracketTitle } : {}),
          ...(caption ? { caption } : {}),
        });
        if (!artifactIds.includes(aid)) {
          artifactIds.push(aid);
        }
      }
      lastIndex = match.index + match[0].length;
    }

    const tail = rawContent.slice(lastIndex).trim();
    if (tail) {
      cells.push({ id: `md-${idx++}`, type: "markdown", content: tail });
    }

    if (artifactIds.length > 0) {
      return {
        effectiveContent: rawContent,
        notebookMeta: {
          isNotebook: true,
          ...(notebookTitle ? { title: notebookTitle } : {}),
          ...extraTutorialFields,
          cells,
          artifactIds,
        },
      };
    }
  }

  if (fallbackArtifactId && rawNotebook?.isNotebook) {
    return {
      effectiveContent: rawContent,
      notebookMeta: {
        isNotebook: true,
        ...(notebookTitle ? { title: notebookTitle } : {}),
        ...extraTutorialFields,
        cells: [
          ...(rawContent ? [{ id: "md-0", type: "markdown" as const, content: rawContent }] : []),
          { id: "art-0", type: "artifact" as const, artifactId: fallbackArtifactId },
        ],
        artifactIds: [fallbackArtifactId],
      },
    };
  }

  return { effectiveContent: rawContent, notebookMeta: null };
}

export function isPostLanguageAllowed(
  post: unknown,
  featureFlagService?: FeatureFlagService,
  user?: Parameters<FeatureFlagService["isEnabled"]>[1],
): boolean {
  if (!featureFlagService) return true;
  const p = (post && typeof post === "object" ? post : {}) as Record<string, unknown>;
  const meta =
    p["metadata"] && typeof p["metadata"] === "object" ? (p["metadata"] as Record<string, unknown>) : undefined;
  const artifactView =
    p["artifact_view"] && typeof p["artifact_view"] === "object"
      ? (p["artifact_view"] as Record<string, unknown>)
      : undefined;
  const metaLang = String(meta?.["language"] || p["language"] || "")
    .trim()
    .toLowerCase();
  const metaDialect = String(meta?.["dialect"] || "")
    .trim()
    .toLowerCase();
  const viewType = String(artifactView?.["view_type"] || p["view_type"] || "")
    .trim()
    .toLowerCase();
  const filename = String(meta?.["filename"] || artifactView?.["name"] || artifactView?.["title"] || "")
    .trim()
    .toLowerCase();
  const title = String(meta?.["artifactTitle"] || artifactView?.["title"] || "")
    .trim()
    .toLowerCase();
  const content = String(p["content"] || "").toLowerCase();

  const isMsx =
    metaLang === "modelscript" ||
    metaLang === "msx" ||
    metaDialect === "modelscript" ||
    metaDialect === "msx" ||
    viewType === "modelscript" ||
    viewType === "msx" ||
    filename.endsWith(".msx") ||
    filename.endsWith(".modelscript") ||
    title.includes(".msx") ||
    content.includes("tiltrotortransitioncontroller.msx") ||
    (content.includes("#modelscript") && (content.includes(".msx") || viewType === "modelscript"));

  if (isMsx) {
    return featureFlagService.isEnabled("lang_modelscript", user);
  }

  if (metaLang) {
    const flagKey = getLanguageFeatureFlagKey(metaLang);
    if (flagKey in FEATURE_FLAGS) {
      return featureFlagService.isEnabled(flagKey, user);
    }
  }

  return true;
}

export function resolveThumbnailsDir(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../public/thumbnails");
}

export async function enrichInlineArtifactConfig(
  artifactType: string,
  rawViewConfig: unknown,
  title?: string,
): Promise<{ viewConfigStr: string; thumbnailUrl?: string | undefined }> {
  let parsed: Record<string, unknown> = {};
  if (typeof rawViewConfig === "string") {
    try {
      parsed = JSON.parse(rawViewConfig) as Record<string, unknown>;
    } catch {
      return { viewConfigStr: rawViewConfig };
    }
  } else if (rawViewConfig && typeof rawViewConfig === "object") {
    parsed = { ...(rawViewConfig as Record<string, unknown>) };
  }

  const inlineCode =
    typeof parsed["code"] === "string"
      ? parsed["code"]
      : typeof parsed["modelicaCode"] === "string"
        ? parsed["modelicaCode"]
        : typeof parsed["source"] === "string"
          ? parsed["source"]
          : "";

  let thumbnailUrl: string | undefined =
    typeof parsed["thumbnailUrl"] === "string" ? parsed["thumbnailUrl"] : undefined;

  if (inlineCode.trim().length > 0 && !parsed["svg"] && artifactType) {
    const uploadDir =
      process.env["UPLOAD_DIR"] ||
      (process.env["DATA_DIR"]
        ? path.join(process.env["DATA_DIR"], "uploads")
        : path.resolve(process.cwd(), "data", "uploads"));
    try {
      if (!fs.existsSync(uploadDir)) {
        fs.mkdirSync(uploadDir, { recursive: true });
      }
      const tempName = `inline-${Date.now()}-${Math.round(Math.random() * 1e9)}.txt`;
      const tempPath = path.join(uploadDir, tempName);
      fs.writeFileSync(tempPath, inlineCode, "utf-8");
      try {
        const parsedTitle = typeof parsed["title"] === "string" ? parsed["title"] : undefined;
        const rawDialect = typeof parsed["dialect"] === "string" ? parsed["dialect"].toLowerCase().trim() : "";
        const effectiveType =
          artifactType === "modelscript" || artifactType === "polyglot-modelscript"
            ? !rawDialect || rawDialect === "modelica"
              ? "modelica-diagram"
              : rawDialect
            : artifactType;
        const preprocessed = await pregenerateServerSvgThumbnail(
          tempPath,
          effectiveType,
          title || parsedTitle || "model",
          uploadDir,
          {
            primaryClass: typeof parsed["primaryClass"] === "string" ? parsed["primaryClass"] : undefined,
            dependencies: Array.isArray(parsed["dependencies"])
              ? (parsed["dependencies"] as Array<{ name: string; version: string }>)
              : undefined,
          },
        );
        if (preprocessed.viewConfigAdditions) {
          parsed = { ...preprocessed.viewConfigAdditions, ...parsed };
        }
        if (preprocessed.svg) {
          parsed["svg"] = preprocessed.svg;
        }
        if (preprocessed.metadata) {
          const existingMeta =
            typeof parsed["metadata"] === "object" && parsed["metadata"] !== null
              ? (parsed["metadata"] as Record<string, unknown>)
              : {};
          parsed["metadata"] = { ...existingMeta, ...preprocessed.metadata };
        }
        if (preprocessed.thumbnailUrl) {
          thumbnailUrl = preprocessed.thumbnailUrl;
          parsed["thumbnailUrl"] = preprocessed.thumbnailUrl;
          parsed["thumbnail_url"] = preprocessed.thumbnailUrl;
        }
      } finally {
        try {
          if (fs.existsSync(tempPath)) {
            fs.unlinkSync(tempPath);
          }
        } catch {
          // ignore cleanup error
        }
      }
    } catch (err) {
      logger.warn("[socialRouter] Inline SVG pre-generation skipped", { error: err });
    }
  }

  return {
    viewConfigStr: JSON.stringify(parsed),
    thumbnailUrl,
  };
}

export function parseNotificationBatchIds(body: unknown): {
  error?: string;
  ids?: number[] | undefined;
} {
  const obj = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
  const rawIds =
    obj["ids"] ??
    obj["notification_ids"] ??
    (obj["id"] !== undefined
      ? [obj["id"]]
      : obj["notification_id"] !== undefined
        ? [obj["notification_id"]]
        : undefined);

  if (Array.isArray(rawIds) && rawIds.length > 500) {
    return { error: "Batch size exceeds maximum limit of 500 notifications" };
  }

  const ids = Array.isArray(rawIds)
    ? Array.from(
        new Set(
          rawIds
            .slice(0, 100)
            .map((v: unknown) => Number(v))
            .filter((n: number) => Number.isFinite(n)),
        ),
      )
    : undefined;

  return { ids };
}

type HydratedPost = NonNullable<ReturnType<LibraryDatabase["getPost"]>>;

function buildPollOptionsPayload(poll: NonNullable<HydratedPost["poll"]>) {
  return poll.options.map((opt) => ({
    type: "Note",
    name: opt.title,
    replies: {
      type: "Collection",
      totalItems: opt.votes_count,
    },
  }));
}

function collectUniqueArtifactIds(
  artifactViewId: number | string | null | undefined,
  notebookArtifactIds?: (number | string)[],
): string[] {
  return Array.from(
    new Set(
      [artifactViewId, ...(notebookArtifactIds || [])]
        .filter((aid): aid is string | number => aid !== undefined && aid !== null && String(aid).trim().length > 0)
        .map((aid) => String(aid).trim()),
    ),
  );
}

export function schedulePostCreatedAsyncTasks(
  database: LibraryDatabase,
  worker: FederationWorker | undefined,
  params: {
    postId: number;
    authorId: number;
    content: string | null | undefined;
    visibility: unknown;
    metadata: Record<string, unknown>;
    notebookMeta: NotebookMeta | null;
    replyToId: number | string | undefined;
    artifactViewId: number | string | null | undefined;
    contentWarning: string | undefined;
    clientSignature: string | undefined;
    keyIdString: string | undefined;
    post: HydratedPost | null | undefined;
  },
): void {
  const {
    postId,
    authorId,
    content,
    visibility,
    metadata,
    notebookMeta,
    replyToId,
    artifactViewId,
    contentWarning,
    clientSignature,
    keyIdString,
    post,
  } = params;

  setTimeout(() => {
    try {
      const effectiveVisibility = String(post?.visibility ?? (typeof visibility === "string" ? visibility : "public"));
      indexPublicPostIntoDiskAnnBestEffort(
        database,
        postId,
        content,
        effectiveVisibility,
        metadata,
        notebookMeta?.dialect,
        notebookMeta?.topics,
      );

      if (replyToId) {
        const parentPost = database.getPost(replyToId);
        if (parentPost && parentPost.author_id) {
          database.createNotification(parentPost.author_id, authorId, "reply", postId);
        }
      }

      MENTION_EXTRACT_RE.lastIndex = 0;
      let match: RegExpExecArray | null;
      const mentions = new Set<string>();
      if (content) {
        while ((match = MENTION_EXTRACT_RE.exec(content)) !== null) {
          if (match[1]) {
            mentions.add(match[1]);
          }
        }
      }

      void (async () => {
        try {
          const fullAuthor = database.getUserFederationInfo(authorId);

          if (fullAuthor && fullAuthor.actor_url && (content || post?.poll)) {
            const remoteFollowers = database.getRemoteFollowersInboxes(authorId);
            const mentionTags: { type: "Mention"; href: string; name: string }[] = [];
            const additionalInboxes: {
              inbox_url: string;
              shared_inbox_url?: string | undefined;
              remote_domain: string;
            }[] = [];

            for (const username of mentions) {
              if (username.includes("@")) {
                try {
                  const { resolveActorHandle } = await import("../federation.js");
                  const resolved = await resolveActorHandle(username, database);
                  if (resolved && resolved.user) {
                    database.createNotification(resolved.user.id, authorId, "mention", postId);
                    if (resolved.actorUrl) {
                      mentionTags.push({
                        type: "Mention",
                        href: resolved.actorUrl,
                        name: `@${resolved.user.username}`,
                      });
                      const endpoints = resolved.actor?.["endpoints"] as
                        { sharedInbox?: string | undefined } | undefined;
                      const inbox =
                        endpoints?.sharedInbox ||
                        (resolved.actor?.["sharedInbox"] as string) ||
                        (resolved.actor?.["inbox"] as string) ||
                        `${resolved.actorUrl}/inbox`;
                      const domain = new URL(resolved.actorUrl).hostname;
                      additionalInboxes.push({
                        inbox_url: inbox,
                        shared_inbox_url:
                          endpoints?.sharedInbox || (resolved.actor?.["sharedInbox"] as string) || undefined,
                        remote_domain: domain,
                      });
                    }
                  }
                } catch {
                  // Ignore lookup errors for unresolvable remote handles
                }
              } else {
                const mentionedUser = database.getUserByUsername(username);
                if (mentionedUser) {
                  database.createNotification(mentionedUser.id, authorId, "mention", postId);
                  if (mentionedUser.account_type === "bot") {
                    database.enqueueBotMention(mentionedUser.id, postId, authorId);
                  }
                }
              }
            }

            const { buildAddressingForVisibility, serializeArtifactAttachment } = await import("../federation.js");
            const addressing = buildAddressingForVisibility(
              (post?.visibility as PostVisibility) || "public",
              fullAuthor.actor_url,
              mentionTags.map((m) => m.href),
            );
            const activeRelays = database.listFederationRelays().filter((r) => r.state === "accepted");

            if (
              remoteFollowers.length > 0 ||
              additionalInboxes.length > 0 ||
              (activeRelays.length > 0 && (post?.visibility || "public") === "public")
            ) {
              const apPostId = `${fullAuthor.actor_url}/posts/${postId}`;

              const noteObject: Record<string, unknown> = {
                id: apPostId,
                type: post?.poll ? "Question" : "Note",
                published: new Date().toISOString(),
                attributedTo: fullAuthor.actor_url,
                content: content || "",
                to: addressing.to,
                cc: addressing.cc,
              };

              if (post?.poll) {
                noteObject[post.poll.multiple ? "anyOf" : "oneOf"] = buildPollOptionsPayload(post.poll);
                if (post.poll.expires_at) {
                  noteObject["endTime"] = post.poll.expires_at;
                }
              }

              const metaCw = typeof metadata["contentWarning"] === "string" ? metadata["contentWarning"] : undefined;
              if (contentWarning || metaCw) {
                noteObject["summary"] = contentWarning || metaCw;
              }

              if (mentionTags.length > 0) {
                noteObject["tag"] = mentionTags;
              }

              if (clientSignature && keyIdString) {
                noteObject["proof"] = {
                  type: "RsaSignature2017",
                  creator: `${fullAuthor.actor_url}#${keyIdString}`,
                  created: new Date().toISOString(),
                  signatureValue: clientSignature,
                };
              } else {
                attachPostProofToNote(postId, noteObject, database);
              }

              const allArtifactIds = collectUniqueArtifactIds(artifactViewId, notebookMeta?.artifactIds);
              if (allArtifactIds.length > 0) {
                const publicUrl = process.env["PUBLIC_URL"] || "https://modelscript.net";
                const attachments = allArtifactIds
                  .map((aid) => {
                    const artifact = database.getArtifactView(aid);
                    return serializeArtifactAttachment(artifact, publicUrl);
                  })
                  .filter(Boolean);
                if (attachments.length > 0) {
                  noteObject["attachment"] = attachments;
                }
              }

              const hasProof = Boolean(noteObject["proof"]);

              const createActivity = {
                "@context": [
                  "https://www.w3.org/ns/activitystreams",
                  ...(hasProof ? ["https://w3id.org/security/data-integrity/v1"] : []),
                  {
                    modelscript: "https://modelscript.net/ns#",
                    viewType: "modelscript:viewType",
                    viewConfig: "modelscript:viewConfig",
                    sourceType: "modelscript:sourceType",
                  },
                ],
                id: `${apPostId}/activity`,
                type: "Create",
                actor: fullAuthor.actor_url,
                published: new Date().toISOString(),
                to: addressing.to,
                cc: addressing.cc,
                object: noteObject,
              };

              const { FederationWorker } = await import("../../services/federation-worker.js");
              const fedWorker = worker || new FederationWorker(database);
              fedWorker.enqueueActivityBroadcast(createActivity, authorId, additionalInboxes);
            }
          }
        } catch (err) {
          logger.error("Failed to broadcast ActivityPub post", { error: err });
        }
      })();

      if (content) {
        const author = database.getUserById(authorId);
        if (author) {
          database.syncPostTopics(postId);

          if (!artifactViewId) {
            const urlRegex = /(https?:\/\/[^\s]+)/g;
            const urlMatch = urlRegex.exec(content);
            let safePreviewUrl: URL | null = null;
            if (urlMatch && urlMatch[1]) {
              try {
                safePreviewUrl = assertSafePublicUrl(urlMatch[1]);
              } catch {
                safePreviewUrl = null;
              }
            }
            if (safePreviewUrl) {
              const url = safePreviewUrl.href;
              void (async () => {
                try {
                  const controller = new AbortController();
                  const timeoutId = setTimeout(() => controller.abort(), 3000);
                  const res = await safePublicFetch(url, {
                    signal: controller.signal,
                    headers: { "User-Agent": "ModelScriptBot/1.0" },
                  });
                  clearTimeout(timeoutId);
                  if (res.ok) {
                    const html = await res.text();

                    let title = "";
                    let description = "";
                    let image = "";

                    const titleMatch =
                      html.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i) ||
                      html.match(/<title[^>]*>([^<]+)<\/title>/i);
                    if (titleMatch) title = titleMatch[1] || "";

                    const descMatch =
                      html.match(/<meta[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i) ||
                      html.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i);
                    if (descMatch) description = descMatch[1] || "";

                    const imgMatch = html.match(/<meta[^>]*property=["']og:image["'][^>]*content=["']([^"']+)["']/i);
                    if (imgMatch) image = imgMatch[1] || "";

                    if (title) {
                      const domain = new URL(url).hostname;
                      const viewConfig = JSON.stringify({ url, domain, title, description, image });
                      const newArtifactId = database.createArtifactView(
                        authorId,
                        "link-preview",
                        "url",
                        viewConfig,
                        title,
                      );
                      database.updatePostArtifactViewId(postId, newArtifactId);
                    }
                  }
                } catch {
                  // Ignore fetch errors
                }
              })();
            }
          }
        }
      }
    } catch (e) {
      logger.error("Failed to process post tasks", { postId, error: e });
    }
  }, 0);
}

export function schedulePostUpdatedActivityBroadcast(
  database: LibraryDatabase,
  worker: FederationWorker | undefined,
  params: {
    postId: string;
    existingPost: HydratedPost;
    updatedPost: HydratedPost | null | undefined;
    effectiveContentWarning: string | null;
    mergedMetadata: Record<string, unknown>;
    artifactViewId: number | string | null | undefined;
    notebookMeta: NotebookMeta | null;
  },
): void {
  const { postId, existingPost, updatedPost, effectiveContentWarning, mergedMetadata, artifactViewId, notebookMeta } =
    params;

  setTimeout(() => {
    void (async () => {
      try {
        if (isFederationDisabled(database.getInstanceSettings())) return;
        const fullAuthor = database.getUserFederationInfo(existingPost.author_id);
        if (!fullAuthor?.actor_url) return;

        const remoteFollowers = database.getRemoteFollowersInboxes(existingPost.author_id);
        const activeRelays = database.listFederationRelays().filter((r) => r.state === "accepted");
        const apPostId = existingPost.ap_id || `${fullAuthor.actor_url}/posts/${postId}`;

        const { buildAddressingForVisibility, serializeArtifactAttachment } = await import("../federation.js");
        const addressing = buildAddressingForVisibility(
          (updatedPost?.visibility as PostVisibility) || "public",
          fullAuthor.actor_url,
          [],
        );

        if (
          remoteFollowers.length > 0 ||
          (activeRelays.length > 0 && (updatedPost?.visibility || "public") === "public")
        ) {
          const noteObject: Record<string, unknown> = {
            id: apPostId,
            type: updatedPost?.poll ? "Question" : "Note",
            published: existingPost.created_at
              ? new Date(existingPost.created_at).toISOString()
              : new Date().toISOString(),
            updated: new Date().toISOString(),
            attributedTo: fullAuthor.actor_url,
            content: updatedPost?.content || "",
            to: addressing.to,
            cc: addressing.cc,
          };

          if (effectiveContentWarning) {
            noteObject["summary"] = effectiveContentWarning;
          }

          if (updatedPost?.poll) {
            noteObject[updatedPost.poll.multiple ? "anyOf" : "oneOf"] = buildPollOptionsPayload(updatedPost.poll);
            if (updatedPost.poll.expires_at) {
              noteObject["endTime"] = updatedPost.poll.expires_at;
            }
          }

          if (mergedMetadata["proof"]) {
            noteObject["proof"] = mergedMetadata["proof"];
          } else {
            attachPostProofToNote(postId, noteObject, database);
          }

          const allArtifactIds = collectUniqueArtifactIds(artifactViewId, notebookMeta?.artifactIds);
          if (allArtifactIds.length > 0) {
            const publicUrl = process.env["PUBLIC_URL"] || "https://modelscript.net";
            const attachments = allArtifactIds
              .map((aid) => {
                const artifact = database.getArtifactView(aid);
                return serializeArtifactAttachment(artifact, publicUrl);
              })
              .filter(Boolean);
            if (attachments.length > 0) {
              noteObject["attachment"] = attachments;
            }
          }

          const hasProof = Boolean(noteObject["proof"]);
          const updateActivity = {
            "@context": [
              "https://www.w3.org/ns/activitystreams",
              ...(hasProof ? ["https://w3id.org/security/data-integrity/v1"] : []),
              {
                modelscript: "https://modelscript.net/ns#",
                viewType: "modelscript:viewType",
                viewConfig: "modelscript:viewConfig",
                sourceType: "modelscript:sourceType",
              },
            ],
            id: `${apPostId}#updates/${Date.now()}`,
            type: "Update",
            actor: fullAuthor.actor_url,
            published: new Date().toISOString(),
            to: addressing.to,
            cc: addressing.cc,
            object: noteObject,
          };

          const { FederationWorker } = await import("../../services/federation-worker.js");
          const fedWorker = worker || new FederationWorker(database);
          fedWorker.enqueueActivityBroadcast(updateActivity, existingPost.author_id);
        }
      } catch (err) {
        logger.error("Failed to broadcast ActivityPub update", { error: err });
      }
    })();
  }, 0);
}

export async function broadcastPostDeleteTombstone(
  database: LibraryDatabase,
  worker: FederationWorker | undefined,
  apId: string,
  authorId: number,
): Promise<void> {
  const fullAuthor = database.getUserFederationInfo(authorId);
  if (!fullAuthor?.actor_url) return;

  const tombstoneActivity = {
    "@context": "https://www.w3.org/ns/activitystreams",
    id: `${apId}#delete`,
    type: "Delete",
    actor: fullAuthor.actor_url,
    to: ["https://www.w3.org/ns/activitystreams#Public"],
    cc: [`${fullAuthor.actor_url}/followers`],
    object: {
      id: apId,
      type: "Tombstone",
    },
  };

  const { FederationWorker } = await import("../../services/federation-worker.js");
  const fedWorker = worker || new FederationWorker(database);
  fedWorker.enqueueActivityBroadcast(tombstoneActivity, authorId);
}
