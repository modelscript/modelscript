// SPDX-License-Identifier: AGPL-3.0-or-later

import type Database from "better-sqlite3";
import type { OpenAlexS3ManifestEntry, ScholarlyWorkRecord } from "../../services/openalex.js";
import { BaseRepository } from "./base.js";

export interface ScholarlyWorkDbRow {
  id?: number | null;
  urn: string;
  openalex_id?: string | null;
  doi?: string | null;
  arxiv_id?: string | null;
  pmid?: string | null;
  isbn?: string | null;
  modelscript_entity_type?: "work" | "post" | "package" | "artifact" | "repo" | "job" | "solution" | null;
  modelscript_entity_id?: string | null;
  title?: string | null;
  subtitle?: string | null;
  abstract?: string | null;
  work_type?: string | null;
  publication_year?: number | string | null;
  publication_date?: string | null;
  venue_name?: string | null;
  venue_issn?: string | null;
  publisher?: string | null;
  volume?: string | null;
  issue?: string | null;
  pages?: string | null;
  language?: string | null;
  license?: string | null;
  is_oa?: number | boolean | null;
  oa_status?: ScholarlyWorkRecord["oaStatus"];
  oa_url?: string | null;
  local_pdf_url?: string | null;
  local_artifact_id?: number | string | null;
  external_locations_json?: string | null;
  authors_json?: string | null;
  concepts_json?: string | null;
  cited_by_count?: number | null;
  references_count?: number | null;
  counts_by_year_json?: string | null;
  referenced_urns_json?: string | null;
  related_urns_json?: string | null;
  citation_key?: string | null;
  canonical_url?: string | null;
  fwci?: number | null;
  partition_url?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface ReferenceLibraryDbRow {
  id?: number | null;
  lib_id?: number | null;
  user_id?: number | null;
  work_id: number;
  collection_id?: number | null;
  collection_name?: string | null;
  collection_color?: string | null;
  reading_status?: string | null;
  rating?: number | null;
  is_favorite?: number | boolean | null;
  notes?: string | null;
  tags_json?: string | null;
  custom_citation_key?: string | null;
  local_pdf_url?: string | null;
  user_local_pdf_url?: string | null;
  added_at?: string | null;
  lib_updated_at?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface OpenAlexPartitionDbRow {
  id: number;
  entity_type?: string | null;
  s3_url: string;
  https_url: string;
  updated_date?: string | null;
  part_name?: string | null;
  content_length?: number | null;
  record_count?: number | null;
  status?: string | null;
  imported_count?: number | null;
  scanned_count?: number | null;
  skipped_count?: number | null;
  filter_config_json?: string | null;
  last_loaded_at?: string | null;
  last_duration_ms?: number | null;
  error_message?: string | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface ReferenceCollectionDbRow {
  id: number;
  user_id?: number | null;
  name: string;
  slug: string;
  description?: string | null;
  color?: string | null;
  icon?: string | null;
  is_public?: number | boolean | null;
  parent_id?: number | null;
  item_count?: number | null;
  created_at?: string | null;
  updated_at?: string | null;
}

export interface CitingPostDbRow {
  id: number;
  content: string;
  created_at: string;
  like_count: number;
  repost_count: number;
  reply_count: number;
  username: string;
  display_name?: string | null;
  avatar_url?: string | null;
}

export interface ScholarlyCatalogStatsRow {
  total_works?: number;
  oa_works?: number;
  local_pdf_works?: number;
  distinct_venues?: number;
  total_citations?: number;
}

export interface FindScholarlyWorkParams {
  urn: string;
  openalexId: string;
  doi: string;
  arxivId: string;
  citationKey: string;
}

export interface SearchScholarlyWorksParams {
  query: string;
  ftsMatch: string | null;
  workType?: string | undefined;
  authorFilter?: string | undefined;
  topicFilter?: string | undefined;
  venueFilter?: string | undefined;
  oaOnly?: boolean | undefined;
  localPdfOnly?: boolean | undefined;
  year?: number | null | undefined;
  sort?: string | undefined;
  page: number;
  perPage: number;
}

export interface ListUserLibraryItemsParams {
  userId: number;
  collectionId?: number | null | undefined;
  status?: string | undefined;
  favoriteOnly?: boolean | undefined;
}

export interface UpsertLibraryItemInput {
  userId: number;
  workId: number;
  collectionId: number | null;
  readingStatus: string;
  rating: number | null;
  isFavorite: boolean;
  notes: string;
  tagsJson: string;
  customCitationKey: string | null;
  localPdfUrl: string | null;
}

export interface UpdateLibraryItemInput {
  itemId: number;
  userId: number;
  workId: number;
  collectionId: number | null | undefined;
  readingStatus: string | null | undefined;
  rating: number | null | undefined;
  isFavorite: number | boolean | null | undefined;
  notes: string | null | undefined;
  tagsJson: string | null | undefined;
  customCitationKey: string | null | undefined;
  localPdfUrl: string | null | undefined;
}

export interface UpsertUserCollectionInput {
  userId: number;
  name: string;
  slug: string;
  description: string | null;
  color: string;
  icon: string;
  isPublic: boolean;
}

const FTS_SORT_ORDER_ALLOWLIST: Record<string, string> = {
  "publication_year:desc": "COALESCE(w.publication_year, 0) DESC, w.cited_by_count DESC",
  newest: "COALESCE(w.publication_year, 0) DESC, w.cited_by_count DESC",
  "publication_year:asc": "COALESCE(w.publication_year, 9999) ASC, w.cited_by_count DESC",
  oldest: "COALESCE(w.publication_year, 9999) ASC, w.cited_by_count DESC",
  "title:asc": "w.title COLLATE NOCASE ASC",
  "cited_by_count:desc":
    "w.cited_by_count DESC, bm25(scholarly_works_fts, 1.0, 10.0, 5.0, 3.0, 6.0, 4.0, 2.0, 8.0, 8.0) ASC",
};

const LIKE_SORT_ORDER_ALLOWLIST: Record<string, string> = {
  "publication_year:desc": "COALESCE(w.publication_year, 0) DESC, w.cited_by_count DESC",
  newest: "COALESCE(w.publication_year, 0) DESC, w.cited_by_count DESC",
  "publication_year:asc": "COALESCE(w.publication_year, 9999) ASC, w.cited_by_count DESC",
  oldest: "COALESCE(w.publication_year, 9999) ASC, w.cited_by_count DESC",
  "title:asc": "w.title COLLATE NOCASE ASC",
};

const DEFAULT_FTS_ORDER_BY =
  "bm25(scholarly_works_fts, 1.0, 10.0, 5.0, 3.0, 6.0, 4.0, 2.0, 8.0, 8.0) ASC, w.cited_by_count DESC";
const DEFAULT_LIKE_ORDER_BY = "w.cited_by_count DESC, w.publication_year DESC";

export class ReferencesRepository extends BaseRepository {
  private get oaDb(): Database.Database {
    return this.facade.openalexDb;
  }

  getScholarlyWorkById(id: number): ScholarlyWorkDbRow | undefined {
    return this.oaDb.prepare(`SELECT * FROM scholarly_works WHERE id = ?`).get(id) as ScholarlyWorkDbRow | undefined;
  }

  findScholarlyWorkByIdentifiers(params: FindScholarlyWorkParams): ScholarlyWorkDbRow | undefined {
    return this.oaDb
      .prepare(
        `SELECT * FROM scholarly_works
         WHERE urn = ? COLLATE NOCASE
            OR (openalex_id IS NOT NULL AND UPPER(openalex_id) = UPPER(?))
            OR (doi IS NOT NULL AND LOWER(doi) = LOWER(?))
            OR (arxiv_id IS NOT NULL AND LOWER(arxiv_id) = LOWER(?))
            OR LOWER(citation_key) = LOWER(?)
         LIMIT 1`,
      )
      .get(params.urn, params.openalexId, params.doi, params.arxivId, params.citationKey) as
      ScholarlyWorkDbRow | undefined;
  }

  searchScholarlyWorks(params: SearchScholarlyWorksParams): { rows: ScholarlyWorkDbRow[]; totalCount: number } {
    const filterConditions: string[] = ["1=1"];
    const filterParams: unknown[] = [];

    if (params.workType && params.workType !== "all") {
      filterConditions.push(`LOWER(w.work_type) = LOWER(?)`);
      filterParams.push(params.workType);
    }
    if (params.authorFilter) {
      filterConditions.push(`w.authors_json LIKE ?`);
      filterParams.push(`%${params.authorFilter}%`);
    }
    if (params.topicFilter) {
      filterConditions.push(`(w.concepts_json LIKE ? OR w.title LIKE ? OR COALESCE(w.abstract, '') LIKE ?)`);
      filterParams.push(`%${params.topicFilter}%`, `%${params.topicFilter}%`, `%${params.topicFilter}%`);
    }
    if (params.venueFilter) {
      filterConditions.push(`LOWER(COALESCE(w.venue_name, '')) LIKE LOWER(?)`);
      filterParams.push(`%${params.venueFilter}%`);
    }
    if (params.oaOnly) {
      filterConditions.push(`(w.is_oa = 1 OR w.local_pdf_url IS NOT NULL)`);
    }
    if (params.localPdfOnly) {
      filterConditions.push(`w.local_pdf_url IS NOT NULL AND w.local_pdf_url != ''`);
    }
    if (params.year && Number.isFinite(params.year)) {
      filterConditions.push(`w.publication_year = ?`);
      filterParams.push(params.year);
    }

    const offset = (params.page - 1) * params.perPage;
    const sortKey = params.sort ?? "cited_by_count:desc";

    let rows: ScholarlyWorkDbRow[] = [];
    let totalCount = 0;

    if (params.ftsMatch) {
      const ftsOrderBy = Object.prototype.hasOwnProperty.call(FTS_SORT_ORDER_ALLOWLIST, sortKey)
        ? FTS_SORT_ORDER_ALLOWLIST[sortKey]!
        : DEFAULT_FTS_ORDER_BY;

      const ftsWhere = [`scholarly_works_fts MATCH ?`, ...filterConditions].join(" AND ");
      const ftsParams = [params.ftsMatch, ...filterParams];

      const countRow = this.oaDb
        .prepare(
          `SELECT COUNT(*) AS cnt
           FROM scholarly_works_fts
           JOIN scholarly_works w ON w.id = scholarly_works_fts.rowid
           WHERE ${ftsWhere}`,
        )
        .get(...ftsParams) as { cnt: number } | undefined;

      totalCount = Number(countRow?.cnt || 0);
      if (totalCount > 0) {
        rows = this.oaDb
          .prepare(
            `SELECT w.*
             FROM scholarly_works_fts
             JOIN scholarly_works w ON w.id = scholarly_works_fts.rowid
             WHERE ${ftsWhere}
             ORDER BY ${ftsOrderBy}
             LIMIT ? OFFSET ?`,
          )
          .all(...ftsParams, params.perPage, offset) as ScholarlyWorkDbRow[];
      }
    }

    if (!params.ftsMatch || (params.query && totalCount === 0)) {
      const likeConditions = [...filterConditions];
      const likeParams = [...filterParams];
      if (params.query) {
        const likeQ = `%${params.query}%`;
        likeConditions.push(
          `(w.title LIKE ? OR w.subtitle LIKE ? OR w.abstract LIKE ? OR w.urn LIKE ? OR COALESCE(w.doi, '') LIKE ? OR COALESCE(w.arxiv_id, '') LIKE ? OR COALESCE(w.venue_name, '') LIKE ? OR w.authors_json LIKE ? OR w.concepts_json LIKE ? OR w.citation_key LIKE ?)`,
        );
        likeParams.push(likeQ, likeQ, likeQ, likeQ, likeQ, likeQ, likeQ, likeQ, likeQ, likeQ);
      }

      const orderBy = Object.prototype.hasOwnProperty.call(LIKE_SORT_ORDER_ALLOWLIST, sortKey)
        ? LIKE_SORT_ORDER_ALLOWLIST[sortKey]!
        : DEFAULT_LIKE_ORDER_BY;

      const whereSql = likeConditions.join(" AND ");
      const countRow = this.oaDb
        .prepare(`SELECT COUNT(*) AS cnt FROM scholarly_works w WHERE ${whereSql}`)
        .get(...likeParams) as { cnt: number };
      totalCount = Number(countRow?.cnt || 0);

      rows = this.oaDb
        .prepare(
          `SELECT w.* FROM scholarly_works w
           WHERE ${whereSql}
           ORDER BY ${orderBy}
           LIMIT ? OFFSET ?`,
        )
        .all(...likeParams, params.perPage, offset) as ScholarlyWorkDbRow[];
    }

    return { rows, totalCount };
  }

  getUserLibraryWorkIds(userId: number): number[] {
    const rows = this.all<{ work_id: number }>(`SELECT work_id FROM reference_library_items WHERE user_id = ?`, userId);
    return rows.map((r) => Number(r.work_id));
  }

  getTopScholarlyWorksForFacets(limit = 2000): ScholarlyWorkDbRow[] {
    return this.oaDb
      .prepare(
        `SELECT id, urn, title, authors_json, concepts_json, venue_name, publication_year, work_type, cited_by_count
         FROM scholarly_works
         ORDER BY cited_by_count DESC
         LIMIT ?`,
      )
      .all(limit) as ScholarlyWorkDbRow[];
  }

  getPublicationYearFacets(limit = 40): Array<{ year: number; count: number }> {
    return this.oaDb
      .prepare(
        `SELECT publication_year AS year, COUNT(*) AS count
         FROM scholarly_works
         WHERE publication_year IS NOT NULL
         GROUP BY publication_year
         ORDER BY publication_year DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{ year: number; count: number }>;
  }

  getWorkTypeFacets(): Array<{ type: string; count: number }> {
    return this.oaDb
      .prepare(
        `SELECT work_type AS type, COUNT(*) AS count
         FROM scholarly_works
         GROUP BY work_type
         ORDER BY count DESC`,
      )
      .all() as Array<{ type: string; count: number }>;
  }

  getTopCitedWorksInPosts(limit = 20): Array<{ urn: string; work_id: number | null; post_citation_count: number }> {
    return this.all<{ urn: string; work_id: number | null; post_citation_count: number }>(
      `SELECT urn, work_id, COUNT(DISTINCT post_id) AS post_citation_count
       FROM post_citations
       GROUP BY urn
       ORDER BY post_citation_count DESC
       LIMIT ?`,
      limit,
    );
  }

  getCitingPostsForWork(workId: number, urn: string, citeKeyUrn: string, limit = 25): CitingPostDbRow[] {
    return this.all<CitingPostDbRow>(
      `SELECT DISTINCT p.id, p.content, p.created_at, p.like_count, p.repost_count, p.reply_count,
              u.username, u.display_name, u.avatar_url
       FROM post_citations pc
       JOIN posts p ON pc.post_id = p.id
       JOIN users u ON p.author_id = u.id
       WHERE (pc.work_id = ?
          OR LOWER(pc.urn) = LOWER(?)
          OR LOWER(pc.urn) = LOWER(?))
         AND COALESCE(p.visibility, 'public') = 'public'
       ORDER BY p.created_at DESC
       LIMIT ?`,
      workId,
      urn,
      citeKeyUrn,
      limit,
    );
  }

  getLibraryItemByUserAndWorkWithCollection(userId: number, workId: number): ReferenceLibraryDbRow | undefined {
    return this.get<ReferenceLibraryDbRow>(
      `SELECT r.*, c.name AS collection_name, c.color AS collection_color
       FROM reference_library_items r
       LEFT JOIN reference_collections c ON r.collection_id = c.id
       WHERE r.user_id = ? AND r.work_id = ?`,
      userId,
      workId,
    );
  }

  getUserLibraryWorksForExport(userId: number, collectionId: number | null): ScholarlyWorkDbRow[] {
    const libRows = collectionId
      ? this.all<{ work_id: number }>(
          `SELECT work_id FROM reference_library_items
           WHERE user_id = ? AND collection_id = ?
           ORDER BY added_at DESC`,
          userId,
          collectionId,
        )
      : this.all<{ work_id: number }>(
          `SELECT work_id FROM reference_library_items
           WHERE user_id = ?
           ORDER BY added_at DESC`,
          userId,
        );

    const getWorkStmt = this.oaDb.prepare(`SELECT * FROM scholarly_works WHERE id = ?`);
    const result: ScholarlyWorkDbRow[] = [];
    for (const lr of libRows) {
      const wr = getWorkStmt.get(lr.work_id) as ScholarlyWorkDbRow | undefined;
      if (wr) result.push(wr);
    }
    return result;
  }

  attachLocalPdfToWork(
    workId: number,
    localPdfUrl: string,
    localArtifactId: number | null,
    externalLocationsJson: string,
  ): void {
    this.oaDb
      .prepare(
        `UPDATE scholarly_works
         SET local_pdf_url = ?,
             local_artifact_id = COALESCE(?, local_artifact_id),
             is_oa = 1,
             oa_status = COALESCE(oa_status, 'local'),
             external_locations_json = ?,
             updated_at = datetime('now')
         WHERE id = ?`,
      )
      .run(localPdfUrl, localArtifactId, externalLocationsJson, workId);
  }

  bulkAddWorksToUserLibrary(userId: number, workIds: number[], collectionId: number | null): void {
    if (workIds.length === 0) return;
    const insertLibStmt = this.prepare(`
      INSERT INTO reference_library_items (user_id, work_id, collection_id, reading_status)
      VALUES (?, ?, ?, 'to_read')
      ON CONFLICT(user_id, work_id) DO UPDATE SET
        collection_id = COALESCE(excluded.collection_id, reference_library_items.collection_id),
        updated_at = datetime('now')
    `);
    this.transaction(() => {
      for (const workId of workIds) {
        insertLibStmt.run(userId, workId, collectionId);
      }
    });
  }

  listUserLibraryItemsWithWorks(
    params: ListUserLibraryItemsParams,
  ): Array<{ item: ReferenceLibraryDbRow; work: ScholarlyWorkDbRow }> {
    const conditions: string[] = ["l.user_id = ?"];
    const queryParams: unknown[] = [params.userId];

    if (params.collectionId && Number.isFinite(params.collectionId)) {
      conditions.push("l.collection_id = ?");
      queryParams.push(params.collectionId);
    }
    if (params.status && params.status !== "all") {
      conditions.push("l.reading_status = ?");
      queryParams.push(params.status);
    }
    if (params.favoriteOnly) {
      conditions.push("l.is_favorite = 1");
    }

    const libRows = this.all<ReferenceLibraryDbRow>(
      `SELECT
         l.id AS lib_id,
         l.work_id,
         l.collection_id,
         l.reading_status,
         l.rating,
         l.is_favorite,
         l.notes,
         l.tags_json,
         l.custom_citation_key,
         l.local_pdf_url AS user_local_pdf_url,
         l.added_at,
         l.updated_at AS lib_updated_at,
         c.name AS collection_name,
         c.color AS collection_color
       FROM reference_library_items l
       LEFT JOIN reference_collections c ON l.collection_id = c.id
       WHERE ${conditions.join(" AND ")}
       ORDER BY l.is_favorite DESC, l.updated_at DESC`,
      ...queryParams,
    );

    const getWorkStmt = this.oaDb.prepare(`SELECT * FROM scholarly_works WHERE id = ?`);
    const paired: Array<{ item: ReferenceLibraryDbRow; work: ScholarlyWorkDbRow }> = [];
    for (const r of libRows) {
      const workRow = getWorkStmt.get(r.work_id) as ScholarlyWorkDbRow | undefined;
      if (!workRow) continue;
      paired.push({ item: r, work: workRow });
    }
    return paired;
  }

  upsertLibraryItem(input: UpsertLibraryItemInput): ReferenceLibraryDbRow | undefined {
    this.run(
      `INSERT INTO reference_library_items (
         user_id, work_id, collection_id, reading_status, rating, is_favorite,
         notes, tags_json, custom_citation_key, local_pdf_url, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
       ON CONFLICT(user_id, work_id) DO UPDATE SET
         collection_id = COALESCE(excluded.collection_id, reference_library_items.collection_id),
         reading_status = COALESCE(excluded.reading_status, reference_library_items.reading_status),
         rating = COALESCE(excluded.rating, reference_library_items.rating),
         is_favorite = excluded.is_favorite,
         notes = CASE WHEN excluded.notes != '' THEN excluded.notes ELSE reference_library_items.notes END,
         tags_json = CASE WHEN excluded.tags_json != '[]' THEN excluded.tags_json ELSE reference_library_items.tags_json END,
         custom_citation_key = COALESCE(excluded.custom_citation_key, reference_library_items.custom_citation_key),
         local_pdf_url = COALESCE(excluded.local_pdf_url, reference_library_items.local_pdf_url),
         updated_at = datetime('now')`,
      input.userId,
      input.workId,
      input.collectionId,
      input.readingStatus,
      input.rating,
      input.isFavorite ? 1 : 0,
      input.notes,
      input.tagsJson,
      input.customCitationKey,
      input.localPdfUrl,
    );

    return this.get<ReferenceLibraryDbRow>(
      `SELECT * FROM reference_library_items WHERE user_id = ? AND work_id = ?`,
      input.userId,
      input.workId,
    );
  }

  getLibraryItemByIdAndUser(itemId: number, userId: number): ReferenceLibraryDbRow | undefined {
    return this.get<ReferenceLibraryDbRow>(
      `SELECT * FROM reference_library_items WHERE id = ? AND user_id = ?`,
      itemId,
      userId,
    );
  }

  updateLibraryItem(input: UpdateLibraryItemInput): {
    updated: ReferenceLibraryDbRow | undefined;
    workRow: ScholarlyWorkDbRow | undefined;
  } {
    const favoriteParam =
      typeof input.isFavorite === "boolean" ? (input.isFavorite ? 1 : 0) : (input.isFavorite ?? null);

    this.run(
      `UPDATE reference_library_items
       SET collection_id = ?,
           reading_status = ?,
           rating = ?,
           is_favorite = ?,
           notes = ?,
           tags_json = ?,
           custom_citation_key = ?,
           local_pdf_url = ?,
           updated_at = datetime('now')
       WHERE id = ? AND user_id = ?`,
      input.collectionId ?? null,
      input.readingStatus ?? null,
      input.rating ?? null,
      favoriteParam,
      input.notes ?? null,
      input.tagsJson ?? null,
      input.customCitationKey ?? null,
      input.localPdfUrl ?? null,
      input.itemId,
      input.userId,
    );

    if (input.localPdfUrl) {
      this.oaDb
        .prepare(`UPDATE scholarly_works SET local_pdf_url = COALESCE(local_pdf_url, ?), is_oa = 1 WHERE id = ?`)
        .run(input.localPdfUrl, input.workId);
    }

    const updated = this.get<ReferenceLibraryDbRow>(`SELECT * FROM reference_library_items WHERE id = ?`, input.itemId);
    const workRow = updated ? this.getScholarlyWorkById(input.workId) : undefined;
    return { updated, workRow };
  }

  deleteLibraryItem(itemId: number, userId: number): boolean {
    const result = this.run(`DELETE FROM reference_library_items WHERE id = ? AND user_id = ?`, itemId, userId);
    return result.changes > 0;
  }

  listUserCollections(userId: number): ReferenceCollectionDbRow[] {
    return this.all<ReferenceCollectionDbRow>(
      `SELECT c.*,
              (SELECT COUNT(*) FROM reference_library_items l WHERE l.collection_id = c.id) AS item_count
       FROM reference_collections c
       WHERE c.user_id = ?
       ORDER BY c.name COLLATE NOCASE ASC`,
      userId,
    );
  }

  upsertUserCollection(input: UpsertUserCollectionInput): ReferenceCollectionDbRow | undefined {
    const info = this.run(
      `INSERT INTO reference_collections (user_id, name, slug, description, color, icon, is_public)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, slug) DO UPDATE SET
         name = excluded.name,
         description = COALESCE(excluded.description, reference_collections.description),
         color = excluded.color,
         updated_at = datetime('now')`,
      input.userId,
      input.name,
      input.slug,
      input.description,
      input.color,
      input.icon,
      input.isPublic ? 1 : 0,
    );

    return this.get<ReferenceCollectionDbRow>(
      `SELECT * FROM reference_collections WHERE id = ? OR (user_id = ? AND slug = ?)`,
      Number(info.lastInsertRowid),
      input.userId,
      input.slug,
    );
  }

  deleteUserCollection(collectionId: number, userId: number): boolean {
    const result = this.run(`DELETE FROM reference_collections WHERE id = ? AND user_id = ?`, collectionId, userId);
    return result.changes > 0;
  }

  getCatalogStats(): ScholarlyCatalogStatsRow | undefined {
    return this.oaDb
      .prepare(
        `SELECT
           COUNT(*) AS total_works,
           SUM(CASE WHEN is_oa = 1 THEN 1 ELSE 0 END) AS oa_works,
           SUM(CASE WHEN local_pdf_url IS NOT NULL AND local_pdf_url != '' THEN 1 ELSE 0 END) AS local_pdf_works,
           COUNT(DISTINCT venue_name) AS distinct_venues,
           COALESCE(SUM(cited_by_count), 0) AS total_citations
         FROM scholarly_works`,
      )
      .get() as ScholarlyCatalogStatsRow | undefined;
  }

  getFtsIndexedCount(): number {
    try {
      const ftsRow = this.oaDb.prepare(`SELECT COUNT(*) AS cnt FROM scholarly_works_fts`).get() as
        { cnt: number } | undefined;
      return Number(ftsRow?.cnt || 0);
    } catch {
      // FTS5 table may not be initialized yet
      return 0;
    }
  }

  listS3Partitions(): OpenAlexPartitionDbRow[] {
    return this.oaDb
      .prepare(
        `SELECT * FROM openalex_s3_partitions
         ORDER BY COALESCE(updated_date, '') DESC, part_name ASC`,
      )
      .all() as OpenAlexPartitionDbRow[];
  }

  upsertS3PartitionsAndList(entity: string, entries: OpenAlexS3ManifestEntry[]): OpenAlexPartitionDbRow[] {
    const oaDb = this.oaDb;
    const upsertStmt = oaDb.prepare(`
      INSERT INTO openalex_s3_partitions (
        entity_type, s3_url, https_url, updated_date, part_name,
        content_length, record_count, status, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, 'unloaded', datetime('now'))
      ON CONFLICT(s3_url) DO UPDATE SET
        https_url = excluded.https_url,
        updated_date = COALESCE(excluded.updated_date, openalex_s3_partitions.updated_date),
        part_name = excluded.part_name,
        content_length = CASE WHEN excluded.content_length > 0 THEN excluded.content_length ELSE openalex_s3_partitions.content_length END,
        record_count = CASE WHEN excluded.record_count > 0 THEN excluded.record_count ELSE openalex_s3_partitions.record_count END,
        updated_at = datetime('now')
    `);

    oaDb.transaction(() => {
      for (const e of entries) {
        upsertStmt.run(entity, e.s3Url, e.httpsUrl, e.updatedDate, e.partName, e.contentLength, e.recordCount);
      }
    })();

    return this.listS3Partitions();
  }

  markS3PartitionLoading(
    s3Url: string,
    httpsUrl: string,
    updatedDate: string | null,
    partName: string,
    filterConfigJson: string,
  ): void {
    this.oaDb
      .prepare(
        `INSERT INTO openalex_s3_partitions (
           entity_type, s3_url, https_url, updated_date, part_name, status, filter_config_json, updated_at
         ) VALUES ('works', ?, ?, ?, ?, 'loading', ?, datetime('now'))
         ON CONFLICT(s3_url) DO UPDATE SET
           status = 'loading',
           filter_config_json = excluded.filter_config_json,
           error_message = NULL,
           updated_at = datetime('now')`,
      )
      .run(s3Url, httpsUrl, updatedDate, partName, filterConfigJson);
  }

  countWorksByPartitionUrl(partitionUrl: string): number | undefined {
    const row = this.oaDb
      .prepare(`SELECT COUNT(*) AS cnt FROM scholarly_works WHERE partition_url = ?`)
      .get(partitionUrl) as { cnt: number } | undefined;
    return row?.cnt !== undefined ? Number(row.cnt) : undefined;
  }

  markS3PartitionLoaded(
    s3Url: string,
    importedCount: number,
    scannedCount: number,
    skippedCount: number,
    durationMs: number,
  ): void {
    this.oaDb
      .prepare(
        `UPDATE openalex_s3_partitions
         SET status = 'loaded',
             imported_count = ?,
             scanned_count = ?,
             skipped_count = ?,
             last_loaded_at = datetime('now'),
             last_duration_ms = ?,
             error_message = NULL,
             updated_at = datetime('now')
         WHERE s3_url = ?`,
      )
      .run(importedCount, scannedCount, skippedCount, durationMs, s3Url);
  }

  unloadAllS3Partitions(): number {
    const oaDb = this.oaDb;
    const info = oaDb.prepare(`DELETE FROM scholarly_works`).run();
    const removedWorks = Number(info.changes || 0);
    oaDb
      .prepare(
        `UPDATE openalex_s3_partitions
         SET status = 'unloaded',
             imported_count = 0,
             scanned_count = 0,
             skipped_count = 0,
             last_loaded_at = NULL,
             updated_at = datetime('now')`,
      )
      .run();
    this.optimizeFtsBestEffort();
    return removedWorks;
  }

  unloadS3Partitions(targetUrls: string[]): number {
    const oaDb = this.oaDb;
    const delWorkStmt = oaDb.prepare(`DELETE FROM scholarly_works WHERE partition_url = ?`);
    const updPartStmt = oaDb.prepare(
      `UPDATE openalex_s3_partitions
       SET status = 'unloaded',
           imported_count = 0,
           scanned_count = 0,
           skipped_count = 0,
           last_loaded_at = NULL,
           updated_at = datetime('now')
       WHERE s3_url = ?`,
    );

    let removedWorks = 0;
    oaDb.transaction(() => {
      for (const u of targetUrls) {
        const info = delWorkStmt.run(u);
        removedWorks += Number(info.changes || 0);
        updPartStmt.run(u);
      }
    })();

    this.optimizeFtsBestEffort();
    return removedWorks;
  }

  rebuildAndOptimizeFts(): number {
    this.oaDb.exec(`
      INSERT INTO scholarly_works_fts(scholarly_works_fts) VALUES('rebuild');
      INSERT INTO scholarly_works_fts(scholarly_works_fts) VALUES('optimize');
    `);
    const ftsRow = this.oaDb.prepare(`SELECT COUNT(*) AS cnt FROM scholarly_works_fts`).get() as
      { cnt: number } | undefined;
    return Number(ftsRow?.cnt || 0);
  }

  private optimizeFtsBestEffort(): void {
    try {
      this.oaDb.exec(`INSERT INTO scholarly_works_fts(scholarly_works_fts) VALUES('optimize');`);
    } catch {
      // FTS5 index optimization is best-effort
    }
  }
}
