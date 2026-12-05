// SPDX-License-Identifier: AGPL-3.0-or-later

import type Database from "better-sqlite3";
import { normalizeUtcTimestamp } from "../facades/core.js";
import type { ArtifactViewRow, PostMetadata, PostPollOption, PostPollView, PostRow } from "../types.js";

const SQLITE_IN_CHUNK_SIZE = 500;

export type RawPostRow = Omit<PostRow, "metadata"> & {
  metadata?: PostMetadata | string | null | undefined;
};

export interface PostHydrationBatchContext {
  bookmarkCounts: Map<string, number>;
  pollsByPostId: Map<string, PostPollView>;
  artifactViewsById: Map<string, ArtifactViewRow>;
  relatedPostsById: Map<string, RawPostRow>;
}

interface RawPollRow {
  id: number;
  post_id: number | string;
  options_json: string;
  expires_at: string | null;
  multiple: number;
  votes_count: number;
  voters_count: number;
}

/**
 * Batch-loads bookmark counts for a set of post IDs in O(1) SQL queries
 * (chunked only if > 500 IDs to stay well below SQLite's bind parameter limit).
 */
export function batchLoadBookmarkCounts(db: Database.Database, postIds: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  const uniqueIds = Array.from(new Set(postIds));
  if (uniqueIds.length === 0) return counts;

  for (let i = 0; i < uniqueIds.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT CAST(post_id AS TEXT) as post_id, COUNT(*) as cnt
         FROM bookmarks
         WHERE post_id IN (${placeholders})
         GROUP BY post_id`,
      )
      .all(...chunk) as { post_id: string; cnt: number }[];
    for (const row of rows) {
      counts.set(String(row.post_id), Number(row.cnt || 0));
    }
  }

  return counts;
}

/**
 * Batch-loads polls (and current user's votes, if any) for a set of post IDs
 * in O(1) SQL queries instead of 1-2 queries per post.
 */
export function batchLoadPostPolls(
  db: Database.Database,
  postIds: readonly string[],
  currentUserId?: number,
): Map<string, PostPollView> {
  const pollsByPostId = new Map<string, PostPollView>();
  const uniqueIds = Array.from(new Set(postIds));
  if (uniqueIds.length === 0) return pollsByPostId;

  try {
    const rawPolls: RawPollRow[] = [];
    for (let i = 0; i < uniqueIds.length; i += SQLITE_IN_CHUNK_SIZE) {
      const chunk = uniqueIds.slice(i, i + SQLITE_IN_CHUNK_SIZE);
      const placeholders = chunk.map(() => "?").join(", ");
      const rows = db
        .prepare(
          `SELECT *, CAST(post_id AS TEXT) as post_id
           FROM post_polls
           WHERE post_id IN (${placeholders})`,
        )
        .all(...chunk) as RawPollRow[];
      for (const r of rows) {
        rawPolls.push(r);
      }
    }

    if (rawPolls.length === 0) return pollsByPostId;

    const votesByPollId = new Map<number, number[]>();
    if (currentUserId && currentUserId > 0) {
      const pollIds = Array.from(new Set(rawPolls.map((r) => r.id)));
      for (let i = 0; i < pollIds.length; i += SQLITE_IN_CHUNK_SIZE) {
        const chunk = pollIds.slice(i, i + SQLITE_IN_CHUNK_SIZE);
        const placeholders = chunk.map(() => "?").join(", ");
        const voteRows = db
          .prepare(
            `SELECT poll_id, option_index
             FROM post_poll_votes
             WHERE voter_user_id = ? AND poll_id IN (${placeholders})`,
          )
          .all(currentUserId, ...chunk) as { poll_id: number; option_index: number }[];
        for (const v of voteRows) {
          let list = votesByPollId.get(v.poll_id);
          if (!list) {
            list = [];
            votesByPollId.set(v.poll_id, list);
          }
          list.push(Number(v.option_index));
        }
      }
    }

    const nowMs = Date.now();
    for (const row of rawPolls) {
      let options: PostPollOption[] = [];
      try {
        const parsed = JSON.parse(row.options_json);
        if (Array.isArray(parsed)) {
          options = parsed.map((o) => ({
            title: String(o.title || ""),
            votes_count: Number(o.votes_count || 0),
          }));
        }
      } catch {
        // Malformed metadata JSON falls back to defaults
      }

      const ownVotes = votesByPollId.get(row.id) ?? [];
      const expired = Boolean(row.expires_at && new Date(row.expires_at).getTime() <= nowMs);
      const postIdStr = String(row.post_id);
      pollsByPostId.set(postIdStr, {
        id: row.id,
        post_id: postIdStr,
        expires_at: row.expires_at,
        expired,
        multiple: Boolean(row.multiple),
        votes_count: Number(row.votes_count || 0),
        voters_count: Number(row.voters_count || 0),
        voted: ownVotes.length > 0,
        own_votes: ownVotes,
        options,
      });
    }
  } catch {
    return pollsByPostId;
  }

  return pollsByPostId;
}

/**
 * Collects all artifact view IDs referenced by a raw post row (primary attachment, metadata, notebook cells,
 * and inline `::artifact{id=...}` directives).
 */
export function extractArtifactIdsFromPostRow(row: Partial<RawPostRow>): string[] {
  const ids = new Set<string>();
  if (row.artifact_view_id !== undefined && row.artifact_view_id !== null) {
    const primary = String(row.artifact_view_id).trim();
    if (primary) ids.add(primary);
  }

  let meta: PostMetadata | undefined;
  if (typeof row.metadata === "string") {
    try {
      let parsed: unknown = JSON.parse(row.metadata);
      if (typeof parsed === "string") {
        parsed = JSON.parse(parsed);
      }
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        meta = parsed as PostMetadata;
      }
    } catch {
      // Ignore malformed metadata JSON
    }
  } else if (row.metadata && typeof row.metadata === "object") {
    meta = row.metadata;
  }

  if (meta) {
    const customArtifactIds = meta["artifactIds"];
    if (Array.isArray(customArtifactIds)) {
      for (const aid of customArtifactIds) {
        if (aid !== undefined && aid !== null && String(aid).trim().length > 0) {
          ids.add(String(aid).trim());
        }
      }
    }
    if (Array.isArray(meta.notebook?.artifactIds)) {
      for (const aid of meta.notebook.artifactIds) {
        if (aid !== undefined && aid !== null && String(aid).trim().length > 0) {
          ids.add(String(aid).trim());
        }
      }
    }
    if (Array.isArray(meta.notebook?.cells)) {
      for (const cell of meta.notebook.cells) {
        if (
          cell?.type === "artifact" &&
          cell.artifactId !== undefined &&
          cell.artifactId !== null &&
          String(cell.artifactId).trim().length > 0
        ) {
          ids.add(String(cell.artifactId).trim());
        }
      }
    }
  }

  if (typeof row.content === "string" && row.content.includes("::artifact")) {
    const directiveRe = /::artifact(?:\[[^\]]*\])?\{([^}]*)\}/g;
    let match: RegExpExecArray | null;
    while ((match = directiveRe.exec(row.content)) !== null) {
      const idMatch = (match[1] || "").match(/(?:^|\s)id\s*=\s*["']?(\d+)["']?/);
      if (idMatch && idMatch[1]) {
        ids.add(String(idMatch[1]));
      }
    }
  }

  return Array.from(ids);
}

/**
 * Batch-loads artifact views for a set of artifact view IDs in O(1) chunked SQL queries.
 */
export function batchLoadArtifactViews(
  db: Database.Database,
  artifactIds: readonly string[],
): Map<string, ArtifactViewRow> {
  const viewsById = new Map<string, ArtifactViewRow>();
  const uniqueIds = Array.from(new Set(artifactIds.map((id) => String(id).trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return viewsById;

  for (let i = 0; i < uniqueIds.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT *, CAST(id AS TEXT) as id FROM artifact_views WHERE id IN (${placeholders})`)
      .all(...chunk) as ArtifactViewRow[];
    for (const row of rows) {
      if (row.created_at) {
        row.created_at = normalizeUtcTimestamp(row.created_at);
      }
      viewsById.set(String(row.id), row);
    }
  }

  // Fallback for JS precision-rounded 17+ digit snowflake IDs not matched exactly
  for (const idStr of uniqueIds) {
    if (!viewsById.has(idStr) && idStr.length >= 17 && /^\d+$/.test(idStr)) {
      const num = Number(idStr);
      if (Number.isFinite(num)) {
        const fuzzy = db
          .prepare(
            `SELECT *, CAST(id AS TEXT) as id
             FROM artifact_views
             WHERE id BETWEEN ? AND ?
             ORDER BY ABS(id - ?) ASC
             LIMIT 1`,
          )
          .get(num - 128, num + 128, num) as ArtifactViewRow | undefined;
        if (fuzzy) {
          if (fuzzy.created_at) {
            fuzzy.created_at = normalizeUtcTimestamp(fuzzy.created_at);
          }
          viewsById.set(idStr, fuzzy);
        }
      }
    }
  }

  return viewsById;
}

/**
 * Batch-loads referenced posts (repost targets / quote targets) with their author metadata and viewer
 * engagement flags in O(1) chunked SQL queries.
 */
export function batchLoadRelatedPosts(
  db: Database.Database,
  postIds: readonly string[],
  currentUserId?: number,
): Map<string, RawPostRow> {
  const postsById = new Map<string, RawPostRow>();
  const uniqueIds = Array.from(new Set(postIds.map((id) => String(id).trim()).filter(Boolean)));
  if (uniqueIds.length === 0) return postsById;

  const uid = currentUserId || -1;
  for (let i = 0; i < uniqueIds.length; i += SQLITE_IN_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + SQLITE_IN_CHUNK_SIZE);
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `
      SELECT p.*,
        CAST(p.id AS TEXT) as id,
        CAST(p.artifact_view_id AS TEXT) as artifact_view_id,
        CAST(p.reply_to_id AS TEXT) as reply_to_id,
        CAST(p.quote_post_id AS TEXT) as quote_post_id,
        CAST(p.repost_of_id AS TEXT) as repost_of_id,
        u.username, u.display_name, u.avatar_url, u.account_type, COALESCE(u.signing_verified, 0) as signing_verified,
        COALESCE(p.like_count, 0) as like_count,
        COALESCE(p.reply_count, 0) as reply_count,
        COALESCE(p.repost_count, 0) as repost_count,
        (SELECT COUNT(*) FROM bookmarks WHERE post_id = p.id) as bookmark_count,
        EXISTS(SELECT 1 FROM likes WHERE post_id=p.id AND user_id=?) as liked,
        EXISTS(SELECT 1 FROM posts WHERE repost_of_id=p.id AND author_id=?) as reposted,
        EXISTS(SELECT 1 FROM bookmarks WHERE post_id=p.id AND user_id=?) as bookmarked
      FROM posts p JOIN users u ON p.author_id = u.id
      WHERE p.id IN (${placeholders})
    `,
      )
      .all(uid, uid, uid, ...chunk) as RawPostRow[];
    for (const row of rows) {
      if (row.id !== undefined && row.id !== null) {
        postsById.set(String(row.id), row);
      }
    }
  }

  return postsById;
}

function collectRelatedTargetIds(rows: Iterable<Partial<RawPostRow>>): string[] {
  const targetIds = new Set<string>();
  for (const row of rows) {
    const selfId = row.id !== undefined && row.id !== null ? String(row.id) : null;
    if (row.repost_of_id !== undefined && row.repost_of_id !== null) {
      const rpId = String(row.repost_of_id).trim();
      if (rpId && rpId !== selfId) targetIds.add(rpId);
    }
    if (row.quote_post_id !== undefined && row.quote_post_id !== null) {
      const qpId = String(row.quote_post_id).trim();
      if (qpId && qpId !== selfId) targetIds.add(qpId);
    }
  }
  return Array.from(targetIds);
}

/**
 * Preloads bookmark counts, polls, referenced artifact views, and 1st-level repost/quote posts
 * for a batch of raw post rows.
 */
export function preloadPostHydrationBatch(
  db: Database.Database,
  rows: readonly Partial<RawPostRow>[],
  currentUserId?: number,
  depth: number = 0,
): PostHydrationBatchContext {
  const relatedPostsById = new Map<string, RawPostRow>();
  if (depth < 2 && rows.length > 0) {
    const level1Ids = collectRelatedTargetIds(rows);
    if (level1Ids.length > 0) {
      const level1Posts = batchLoadRelatedPosts(db, level1Ids, currentUserId);
      for (const [id, postRow] of level1Posts) {
        relatedPostsById.set(id, postRow);
      }
      if (depth + 1 < 2 && level1Posts.size > 0) {
        const level2Ids = collectRelatedTargetIds(level1Posts.values()).filter((id) => !relatedPostsById.has(id));
        if (level2Ids.length > 0) {
          const level2Posts = batchLoadRelatedPosts(db, level2Ids, currentUserId);
          for (const [id, postRow] of level2Posts) {
            relatedPostsById.set(id, postRow);
          }
        }
      }
    }
  }

  const allPostIds: string[] = [];
  const missingBookmarkPostIds: string[] = [];
  const artifactIds: string[] = [];

  for (const row of rows) {
    if (row.id !== undefined && row.id !== null) {
      const idStr = String(row.id);
      allPostIds.push(idStr);
      if (row.bookmark_count === undefined) {
        missingBookmarkPostIds.push(idStr);
      }
    }
    artifactIds.push(...extractArtifactIdsFromPostRow(row));
  }

  for (const relRow of relatedPostsById.values()) {
    if (relRow.id !== undefined && relRow.id !== null) {
      const idStr = String(relRow.id);
      allPostIds.push(idStr);
      if (relRow.bookmark_count === undefined) {
        missingBookmarkPostIds.push(idStr);
      }
    }
    artifactIds.push(...extractArtifactIdsFromPostRow(relRow));
  }

  return {
    bookmarkCounts: batchLoadBookmarkCounts(db, missingBookmarkPostIds),
    pollsByPostId: batchLoadPostPolls(db, allPostIds, currentUserId),
    artifactViewsById: batchLoadArtifactViews(db, artifactIds),
    relatedPostsById,
  };
}
