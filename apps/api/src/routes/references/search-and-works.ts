// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import {
  buildCitationKey,
  buildFts5MatchQuery,
  exportScholarlyCitations,
  fetchOpenAlexWorksLive,
  formatScholarlyCitation,
  isOnlineOpenAlexAllowed,
  normalizeCitationUrn,
  parseBibtexToWorks,
  parseRisToWorks,
  type CitationExportFormatId,
  type CitationStyleId,
  type ScholarlyAuthor,
  type ScholarlyConcept,
  type ScholarlyExternalLocation,
  type ScholarlyWorkRecord,
} from "../../services/openalex.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  ALL_EXPORTS,
  ALL_STYLES,
  buildAllCitationExports,
  buildAllCitationStyles,
  lookupLocalWork,
  mapDbRowToWork,
  RESOLVED_SOURCE_RESPONSE_SCHEMA,
  resolveUrnToWork,
  safeJsonParse,
  SCHOLARLY_AUTHOR_SCHEMA,
  SCHOLARLY_CONCEPT_SCHEMA,
  SCHOLARLY_EXTERNAL_LOCATION_SCHEMA,
  SCHOLARLY_WORK_SCHEMA,
  SCHOLARLY_YEAR_COUNT_SCHEMA,
} from "./reference-helpers.js";

/**
 * Mounts scholarly reference search, facets, URN/work resolution, citation export, work creation,
 * local PDF attachment, and BibTeX/RIS/identifier import routes.
 */
export function createSearchAndWorksRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/references/search
   * High-speed SQLite FTS5 (`scholarly_works_fts`) BM25 full-text search on dedicated `openalex.db`.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/references",
      path: "/search",
      summary: "Search scholarly references",
      tags: ["references"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          q: { type: "string", description: "Full-text search query or ModelScript URN." },
          query: { type: "string", description: "Alias for q." },
          type: { type: "string", description: "Work type filter." },
          author: { type: "string", description: "Author filter." },
          topic: { type: "string", description: "Topic/concept filter." },
          concept: { type: "string", description: "Alias for topic." },
          venue: { type: "string", description: "Venue filter." },
          oa: { type: "string", description: "Open access only ('true' or '1')." },
          local_pdf: { type: "string", description: "Local PDF only ('true' or '1')." },
          year: { type: "string", description: "Publication year filter." },
          sort: { type: "string", description: "Sort order (e.g. 'cited_by_count:desc')." },
          page: { type: "string", description: "Page number (1-indexed)." },
          per_page: { type: "string", description: "Results per page (1-50)." },
          limit: { type: "string", description: "Alias for per_page (1-50)." },
          local_only: { type: "string", description: "Disable live OpenAlex fallback ('true')." },
        },
      } as const,
      responses: {
        200: {
          description: "Scholarly reference search results",
          schema: {
            type: "object",
            properties: {
              results: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    ...SCHOLARLY_WORK_SCHEMA.properties,
                    inUserLibrary: { type: "boolean", required: true },
                  },
                },
              },
              works: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    ...SCHOLARLY_WORK_SCHEMA.properties,
                    inUserLibrary: { type: "boolean", required: true },
                  },
                },
              },
              totalCount: { type: "number", required: true },
              page: { type: "number", required: true },
              perPage: { type: "number", required: true },
              searchEngine: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, query, res, send }) => {
      try {
        const q = String(query.q || query.query || "").trim();
        const workType = String(query.type || "").trim();
        const authorFilter = String(query.author || "").trim();
        const topicFilter = String(query.topic || query.concept || "").trim();
        const venueFilter = String(query.venue || "").trim();
        const oaOnly = query.oa === "true" || query.oa === "1";
        const localPdfOnly = query.local_pdf === "true" || query.local_pdf === "1";
        const year = query.year ? Number(query.year) : null;
        const sort = String(query.sort || "cited_by_count:desc").trim();
        const page = Math.max(1, Number(query.page || 1));
        const perPage = Math.min(50, Math.max(1, Number(query.per_page || query.limit || 20)));

        // If query is an explicit ModelScript entity URN, resolve it into openalex.db
        if (q && q.startsWith("urn:modelscript:")) {
          await resolveUrnToWork(database, q);
        }

        // Optionally query live OpenAlex if explicitly enabled via OPENALEX_USE_API=true
        if (q && query.local_only !== "true" && isOnlineOpenAlexAllowed()) {
          const filters: string[] = [];
          if (oaOnly) filters.push("is_oa:true");
          if (workType && workType !== "all") filters.push(`type:${workType}`);
          if (year && Number.isFinite(year)) filters.push(`publication_year:${year}`);
          const liveResult = await fetchOpenAlexWorksLive({
            query: q,
            filter: filters.length > 0 ? filters.join(",") : undefined,
            sort: sort === "publication_year:desc" ? "publication_year:desc" : "cited_by_count:desc",
            page: 1,
            perPage: 12,
          });
          if (liveResult && liveResult.results.length > 0) {
            for (const w of liveResult.results) {
              database.upsertScholarlyWork(w);
            }
          }
        }

        const ftsMatch = q ? buildFts5MatchQuery(q) : null;
        const { rows, totalCount } = database.references.searchScholarlyWorks({
          query: q,
          ftsMatch,
          workType,
          authorFilter,
          topicFilter,
          venueFilter,
          oaOnly,
          localPdfOnly,
          year,
          sort,
          page,
          perPage,
        });

        const results = rows.map(mapDbRowToWork);

        // Attach saved library state if user is authenticated
        let savedWorkIds = new Set<number>();
        if (req.user?.id && results.length > 0) {
          savedWorkIds = new Set(database.references.getUserLibraryWorkIds(req.user.id));
        }

        const mappedResults = results.map((w) => ({
          ...w,
          inUserLibrary: w.id ? savedWorkIds.has(w.id) : false,
        }));

        send(200, {
          results: mappedResults,
          works: mappedResults,
          totalCount,
          page,
          perPage,
          searchEngine: ftsMatch ? "sqlite-fts5-bm25" : "sqlite-index",
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to search scholarly works") });
      }
    },
  );

  /**
   * GET /api/v1/references/facets
   * Returns aggregated browse facets (Topics/Concepts, Authors, Venues/Journals, Years, Work Types, and Community Cited Works)
   * from `openalex.db` and `modelscript.db`.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/references",
      path: "/facets",
      summary: "Get scholarly catalog facets",
      tags: ["references"],
      responses: {
        200: {
          description: "Aggregated scholarly catalog facets",
          schema: {
            type: "object",
            properties: {
              topics: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    name: { type: "string", required: true },
                    workCount: { type: "number", required: true },
                    totalCitations: { type: "number", required: true },
                  },
                },
              },
              authors: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    name: { type: "string", required: true },
                    affiliation: { type: "string", required: true, nullable: true },
                    orcid: { type: "string", required: true, nullable: true },
                    openalexId: { type: "string", required: true, nullable: true },
                    workCount: { type: "number", required: true },
                    totalCitations: { type: "number", required: true },
                  },
                },
              },
              venues: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    name: { type: "string", required: true },
                    workCount: { type: "number", required: true },
                    totalCitations: { type: "number", required: true },
                  },
                },
              },
              years: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    year: { type: "number", required: true },
                    count: { type: "number", required: true },
                  },
                },
              },
              workTypes: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    type: { type: "string", required: true },
                    count: { type: "number", required: true },
                  },
                },
              },
              communityCited: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    urn: { type: "string", required: true },
                    title: { type: "string", required: true },
                    authors: { type: "array", required: true, items: SCHOLARLY_AUTHOR_SCHEMA },
                    publicationYear: { type: "number", required: true, nullable: true },
                    venueName: { type: "string", required: true, nullable: true },
                    citedByCount: { type: "number", required: true },
                    postCitationCount: { type: "number", required: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        // Scan up to 2000 top-cited works in openalex.db to compute rich author & topic facets in sub-millisecond time
        const workRows = database.references.getTopScholarlyWorksForFacets(2000);

        const topicMap = new Map<string, { name: string; workCount: number; totalCitations: number }>();
        const authorMap = new Map<
          string,
          {
            name: string;
            affiliation: string | null;
            orcid: string | null;
            openalexId: string | null;
            workCount: number;
            totalCitations: number;
          }
        >();
        const venueMap = new Map<string, { name: string; workCount: number; totalCitations: number }>();

        for (const row of workRows) {
          const cited = Number(row.cited_by_count || 0);

          const concepts = safeJsonParse<ScholarlyConcept[]>(row.concepts_json, []);
          const seenTopicsInWork = new Set<string>();
          for (const c of concepts) {
            const name = String(c?.name || "").trim();
            if (!name) continue;
            const key = name.toLowerCase();
            if (seenTopicsInWork.has(key)) continue;
            seenTopicsInWork.add(key);
            const existing = topicMap.get(key);
            if (existing) {
              existing.workCount += 1;
              existing.totalCitations += cited;
            } else {
              topicMap.set(key, { name, workCount: 1, totalCitations: cited });
            }
          }

          const authors = safeJsonParse<ScholarlyAuthor[]>(row.authors_json, []);
          const seenAuthorsInWork = new Set<string>();
          for (const a of authors) {
            const name = String(a?.name || "").trim();
            if (!name) continue;
            const key = name.toLowerCase();
            if (seenAuthorsInWork.has(key)) continue;
            seenAuthorsInWork.add(key);
            const existing = authorMap.get(key);
            if (existing) {
              existing.workCount += 1;
              existing.totalCitations += cited;
              if (!existing.affiliation && a.affiliation) existing.affiliation = a.affiliation;
              if (!existing.orcid && a.orcid) existing.orcid = a.orcid;
              if (!existing.openalexId && a.openalexId) existing.openalexId = a.openalexId;
            } else {
              authorMap.set(key, {
                name,
                affiliation: a.affiliation || null,
                orcid: a.orcid || null,
                openalexId: a.openalexId || null,
                workCount: 1,
                totalCitations: cited,
              });
            }
          }

          const venue = String(row.venue_name || "").trim();
          if (venue) {
            const vKey = venue.toLowerCase();
            const existing = venueMap.get(vKey);
            if (existing) {
              existing.workCount += 1;
              existing.totalCitations += cited;
            } else {
              venueMap.set(vKey, { name: venue, workCount: 1, totalCitations: cited });
            }
          }
        }

        const topics = Array.from(topicMap.values())
          .sort((a, b) => b.workCount - a.workCount || b.totalCitations - a.totalCitations)
          .slice(0, 40);

        const authors = Array.from(authorMap.values())
          .sort((a, b) => b.workCount - a.workCount || b.totalCitations - a.totalCitations)
          .slice(0, 40);

        const venues = Array.from(venueMap.values())
          .sort((a, b) => b.workCount - a.workCount || b.totalCitations - a.totalCitations)
          .slice(0, 30);

        const yearRows = database.references.getPublicationYearFacets(40);
        const typeRows = database.references.getWorkTypeFacets();

        // Community cited works across local ModelScript posts
        const postCiteRows = database.references.getTopCitedWorksInPosts(20);

        const communityCited: Array<{
          urn: string;
          title: string;
          authors: ScholarlyAuthor[];
          publicationYear: number | null;
          venueName: string | null;
          citedByCount: number;
          postCitationCount: number;
        }> = [];

        for (const pc of postCiteRows) {
          const work =
            (pc.work_id ? lookupLocalWork(database, String(pc.work_id)) : null) || lookupLocalWork(database, pc.urn);
          communityCited.push({
            urn: work?.urn || pc.urn,
            title: work?.title || pc.urn,
            authors: work?.authors || [],
            publicationYear: work?.publicationYear ?? null,
            venueName: work?.venueName ?? null,
            citedByCount: work?.citedByCount ?? 0,
            postCitationCount: Number(pc.post_citation_count || 1),
          });
        }

        send(200, {
          topics,
          authors,
          venues,
          years: yearRows.map((y) => ({ year: Number(y.year), count: Number(y.count) })),
          workTypes: typeRows.map((t) => ({ type: String(t.type || "article"), count: Number(t.count) })),
          communityCited,
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to compute scholarly catalog facets") });
      }
    },
  );

  /**
   * Shared helper for resolving a URN/identifier into a full Source Detail payload.
   */
  const resolveSourcePayload = async (req: Request, res: Response) => {
    const splatRaw =
      (req.params as Record<string, string | string[] | undefined>)["splat"] ??
      (req.params as Record<string, string | undefined>)["0"];
    const wildcardParam = Array.isArray(splatRaw) ? splatRaw.join("/") : splatRaw;
    const rawUrn = String(
      req.query["urn"] || req.query["id"] || req.params["identifier"] || wildcardParam || "",
    ).trim();

    if (!rawUrn) {
      res.status(400).json({ error: "Missing 'urn' or identifier parameter" });
      return null;
    }

    const work = await resolveUrnToWork(database, rawUrn);
    if (!work) {
      res.status(404).json({ error: `Could not resolve scholarly source for '${rawUrn}'` });
      return null;
    }

    // Compute citations & exports
    const citations = buildAllCitationStyles(work);
    const exports = buildAllCitationExports(work);

    // Find ModelScript posts citing this work or its normalized URN / citationKey / DOI
    const citingPosts = database.references.getCitingPostsForWork(
      work.id ?? -1,
      work.urn,
      `urn:cite:${work.citationKey}`,
      25,
    );

    // Resolve referenced works & related works summaries
    const resolveSummaries = (urnList: string[]) => {
      const items: ScholarlyWorkRecord[] = [];
      for (const refUrn of urnList.slice(0, 12)) {
        const found = lookupLocalWork(database, refUrn);
        if (found) items.push(found);
      }
      return items;
    };

    const referencedWorks = resolveSummaries(work.referencedUrns || []);
    const relatedWorks = resolveSummaries(work.relatedUrns || []);

    // Check user's personal reference library if logged in
    let libraryItem: Record<string, unknown> | null = null;
    if (req.user?.id && work.id) {
      const libRow = database.references.getLibraryItemByUserAndWorkWithCollection(req.user.id, work.id);
      if (libRow) {
        libraryItem = {
          id: Number(libRow.id),
          workId: Number(libRow.work_id),
          collectionId: libRow.collection_id ? Number(libRow.collection_id) : null,
          collectionName: libRow.collection_name || null,
          collectionColor: libRow.collection_color || null,
          readingStatus: libRow.reading_status,
          rating: libRow.rating ? Number(libRow.rating) : null,
          isFavorite: Boolean(libRow.is_favorite),
          notes: libRow.notes || "",
          tags: safeJsonParse<string[]>(libRow.tags_json, []),
          customCitationKey: libRow.custom_citation_key || null,
          localPdfUrl: libRow.local_pdf_url || null,
          addedAt: libRow.added_at,
          updatedAt: libRow.updated_at,
        };
      }
    }

    return {
      work,
      citations,
      exports,
      citedByPosts: citingPosts.map((p) => ({
        id: Number(p.id),
        postId: Number(p.id),
        content: p.content,
        createdAt: p.created_at,
        likeCount: Number(p.like_count || 0),
        repostCount: Number(p.repost_count || 0),
        replyCount: Number(p.reply_count || 0),
        author: {
          username: p.username,
          displayName: p.display_name || p.username,
          avatarUrl: p.avatar_url || null,
        },
      })),
      referencedWorks,
      relatedWorks,
      libraryItem,
    };
  };

  const handleResolveSource = async (req: Request, res: Response) => {
    try {
      const payload = await resolveSourcePayload(req, res);
      if (payload) {
        res.json(payload);
      }
    } catch (err) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to resolve citation URN") });
    }
  };

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/references",
      path: "/resolve",
      summary: "Resolve a citation URN or scholarly identifier",
      tags: ["references"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          urn: { type: "string", description: "Citation URN or identifier to resolve." },
          id: { type: "string", description: "Alias for urn." },
        },
      } as const,
      responses: {
        200: {
          description: "Resolved scholarly work with formatted citations and exports",
          schema: {
            type: "object",
            properties: {
              work: { ...SCHOLARLY_WORK_SCHEMA, required: true },
              citations: {
                type: "object",
                required: true,
                properties: {},
                additionalProperties: { type: "string" },
              },
              exports: {
                type: "object",
                required: true,
                properties: {},
                additionalProperties: { type: "string" },
              },
              citedByPosts: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    postId: { type: "number", required: true },
                    content: { type: "string", required: true, nullable: true },
                    createdAt: { type: "string", required: true },
                    likeCount: { type: "number", required: true },
                    repostCount: { type: "number", required: true },
                    replyCount: { type: "number", required: true },
                    author: {
                      type: "object",
                      required: true,
                      properties: {
                        username: { type: "string", required: true },
                        displayName: { type: "string", required: true },
                        avatarUrl: { type: "string", required: true, nullable: true },
                      },
                    },
                  },
                },
              },
              referencedWorks: { type: "array", required: true, items: SCHOLARLY_WORK_SCHEMA },
              relatedWorks: { type: "array", required: true, items: SCHOLARLY_WORK_SCHEMA },
              libraryItem: {
                type: "object",
                required: true,
                nullable: true,
                properties: {},
                additionalProperties: true,
              },
            },
          } as const,
        },
      },
    },
    async ({ req, res, send }) => {
      try {
        const payload = await resolveSourcePayload(req, res);
        if (payload) {
          send(200, payload);
        }
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to resolve citation URN") });
      }
    },
  );
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/references",
      path: "/works/:identifier",
      summary: "Get scholarly work details by identifier",
      tags: ["references"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          identifier: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Resolved scholarly work with formatted citations and exports",
          schema: RESOLVED_SOURCE_RESPONSE_SCHEMA,
        },
      },
    },
    async ({ req, res, send }) => {
      try {
        const payload = await resolveSourcePayload(req, res);
        if (payload) {
          send(200, payload);
        }
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to resolve citation URN") });
      }
    },
  );
  router.get("/works/*splat", optionalAuth, handleResolveSource);

  /**
   * GET /api/v1/references/export (and /api/v1/citations/export)
   * Exports one or multiple works/URNs in BibTeX, BibLaTeX, RIS, CSL-JSON, CITATION.cff, EndNote, or formatted style.
   */
  router.get("/export", optionalAuth, async (req: Request, res: Response) => {
    try {
      const formatRaw = String(req.query["format"] || "bibtex")
        .trim()
        .toLowerCase();
      const rawUrns = String(req.query["urns"] || req.query["urn"] || "").trim();
      const collectionId = req.query["collection_id"] ? Number(req.query["collection_id"]) : null;

      const works: ScholarlyWorkRecord[] = [];
      if (rawUrns) {
        const list = rawUrns
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        for (const u of list) {
          const resolved = await resolveUrnToWork(database, u);
          if (resolved) works.push(resolved);
        }
      } else if (req.user?.id) {
        const workRows = database.references.getUserLibraryWorksForExport(req.user.id, collectionId);
        for (const wr of workRows) {
          works.push(mapDbRowToWork(wr));
        }
      }

      if (works.length === 0) {
        res.status(404).json({ error: "No scholarly works found to export" });
        return;
      }

      if (ALL_STYLES.includes(formatRaw as CitationStyleId)) {
        const formatted = works.map((w) => formatScholarlyCitation(w, formatRaw as CitationStyleId)).join("\n\n");
        if (req.query["json"] === "true") {
          res.json({ format: formatRaw, count: works.length, content: formatted });
          return;
        }
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        res.send(formatted);
        return;
      }

      const exportFmt: CitationExportFormatId = ALL_EXPORTS.includes(formatRaw as CitationExportFormatId)
        ? (formatRaw as CitationExportFormatId)
        : "bibtex";
      const output = exportScholarlyCitations(works, exportFmt);

      if (req.query["json"] === "true") {
        res.json({ format: exportFmt, count: works.length, content: output });
        return;
      }

      const extMap: Record<CitationExportFormatId, { ext: string; mime: string }> = {
        bibtex: { ext: "bib", mime: "application/x-bibtex; charset=utf-8" },
        biblatex: { ext: "bib", mime: "application/x-bibtex; charset=utf-8" },
        ris: { ext: "ris", mime: "application/x-research-info-systems; charset=utf-8" },
        "csl-json": { ext: "json", mime: "application/json; charset=utf-8" },
        cff: { ext: "cff", mime: "text/yaml; charset=utf-8" },
        enw: { ext: "enw", mime: "application/x-endnote-refer; charset=utf-8" },
      };

      const meta = extMap[exportFmt];
      const fileSlug = works.length === 1 ? works[0]!.citationKey || "citation" : "modelscript-references";
      res.setHeader("Content-Type", meta.mime);
      res.setHeader("Content-Disposition", `attachment; filename="${fileSlug}.${meta.ext}"`);
      res.send(output);
    } catch (err) {
      res.status(500).json({ error: publicErrorMessage(err, "Failed to export citations") });
    }
  });

  /**
   * POST /api/v1/references/works
   * Creates or updates a scholarly work record in the central catalog (including localPdfUrl or externalLocations).
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/references",
      path: "/works",
      summary: "Create or update a scholarly work record",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          title: { type: "string", required: true },
          urn: { type: "string" },
          openalexId: { type: "string", nullable: true },
          doi: { type: "string", nullable: true },
          arxivId: { type: "string", nullable: true },
          pmid: { type: "string", nullable: true },
          isbn: { type: "string", nullable: true },
          modelscriptEntityType: {
            type: "string",
            enum: ["work", "post", "package", "artifact", "repo", "job", "solution"] as const,
            nullable: true,
          },
          modelscriptEntityId: { type: "string", nullable: true },
          subtitle: { type: "string", nullable: true },
          abstract: { type: "string", nullable: true },
          workType: { type: "string" },
          publicationYear: { type: "number", nullable: true },
          publicationDate: { type: "string", nullable: true },
          venueName: { type: "string", nullable: true },
          venueIssn: { type: "string", nullable: true },
          publisher: { type: "string", nullable: true },
          volume: { type: "string", nullable: true },
          issue: { type: "string", nullable: true },
          pages: { type: "string", nullable: true },
          language: { type: "string", nullable: true },
          license: { type: "string", nullable: true },
          isOa: { type: "boolean" },
          oaStatus: {
            type: "string",
            enum: ["gold", "green", "hybrid", "bronze", "closed", "local"] as const,
            nullable: true,
          },
          oaUrl: { type: "string", nullable: true },
          localPdfUrl: { type: "string", nullable: true },
          localArtifactId: { type: "number", nullable: true },
          externalLocations: { type: "array", items: SCHOLARLY_EXTERNAL_LOCATION_SCHEMA },
          authors: { type: "array" },
          concepts: { type: "array", items: SCHOLARLY_CONCEPT_SCHEMA },
          citedByCount: { type: "number" },
          referencesCount: { type: "number" },
          countsByYear: { type: "array", items: SCHOLARLY_YEAR_COUNT_SCHEMA },
          referencedUrns: { type: "array", items: { type: "string" } },
          relatedUrns: { type: "array", items: { type: "string" } },
          citationKey: { type: "string" },
          canonicalUrl: { type: "string", nullable: true },
        },
      } as const,
      responses: {
        201: {
          description: "Saved scholarly work with formatted citations and exports",
          schema: {
            type: "object",
            properties: {
              work: { ...SCHOLARLY_WORK_SCHEMA, required: true },
              citations: {
                type: "object",
                required: true,
                properties: {},
                additionalProperties: { type: "string" },
              },
              exports: {
                type: "object",
                required: true,
                properties: {},
                additionalProperties: { type: "string" },
              },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      try {
        const title = String(body?.title || "").trim();
        if (!title) {
          res.status(400).json({ error: "Title is required" });
          return;
        }

        const authors: ScholarlyAuthor[] = Array.isArray(body?.authors)
          ? body.authors.map((a: unknown) =>
              typeof a === "string"
                ? { name: a.trim() }
                : {
                    name: String((a as { name?: string })?.name || "Unknown Author"),
                    ...(a as Record<string, unknown>),
                  },
            )
          : [{ name: req.user?.username || "ModelScript Researcher" }];

        const pubYear = body?.publicationYear ? Number(body.publicationYear) : new Date().getFullYear();
        const citationKey = body?.citationKey || buildCitationKey(authors, pubYear, title);
        const rawUrn =
          body?.urn ||
          (body?.doi ? `urn:doi:${String(body.doi).toLowerCase()}` : null) ||
          (body?.arxivId ? `urn:arxiv:${String(body.arxivId)}` : null) ||
          (body?.openalexId ? `urn:openalex:${String(body.openalexId).toUpperCase()}` : null) ||
          `urn:cite:${citationKey}`;
        const urn = normalizeCitationUrn(rawUrn);

        const externalLocations: ScholarlyExternalLocation[] = Array.isArray(body?.externalLocations)
          ? [...body.externalLocations]
          : [];
        const localPdfUrl = body?.localPdfUrl ? String(body.localPdfUrl).trim() : null;
        if (
          localPdfUrl &&
          !((localPdfUrl.startsWith("/") && !localPdfUrl.startsWith("//")) || /^https?:\/\//i.test(localPdfUrl))
        ) {
          res.status(400).json({ error: "Invalid localPdfUrl: must be a relative path or http(s) URL" });
          return;
        }
        if (localPdfUrl) {
          externalLocations.unshift({
            source: "ModelScript Local Instance Archive",
            hostType: "local_instance",
            landingPageUrl: `/sources/${encodeURIComponent(urn)}`,
            pdfUrl: localPdfUrl,
            isOa: true,
            version: "publishedVersion",
          });
        }

        const workRecord: ScholarlyWorkRecord = {
          urn,
          openalexId: body?.openalexId || null,
          doi: body?.doi ? String(body.doi).toLowerCase() : null,
          arxivId: body?.arxivId || null,
          pmid: body?.pmid || null,
          isbn: body?.isbn || null,
          modelscriptEntityType: body?.modelscriptEntityType || "work",
          modelscriptEntityId: body?.modelscriptEntityId || null,
          title,
          subtitle: body?.subtitle || null,
          abstract: body?.abstract || null,
          workType: body?.workType || "article",
          publicationYear: pubYear,
          publicationDate: body?.publicationDate || `${pubYear}-01-01`,
          venueName: body?.venueName || null,
          venueIssn: body?.venueIssn || null,
          publisher: body?.publisher || null,
          volume: body?.volume || null,
          issue: body?.issue || null,
          pages: body?.pages || null,
          language: body?.language || "en",
          license: body?.license || null,
          isOa: Boolean(body?.isOa || localPdfUrl || body?.oaUrl),
          oaStatus: localPdfUrl ? "local" : body?.oaStatus || (body?.isOa ? "green" : "closed"),
          oaUrl: body?.oaUrl || localPdfUrl || null,
          localPdfUrl,
          localArtifactId: body?.localArtifactId ? Number(body.localArtifactId) : null,
          externalLocations,
          authors,
          concepts: Array.isArray(body?.concepts) ? body.concepts : [],
          citedByCount: Number(body?.citedByCount || 0),
          referencesCount: Number(body?.referencesCount || 0),
          countsByYear: Array.isArray(body?.countsByYear) ? body.countsByYear : [],
          referencedUrns: Array.isArray(body?.referencedUrns) ? body.referencedUrns : [],
          relatedUrns: Array.isArray(body?.relatedUrns) ? body.relatedUrns : [],
          citationKey,
          sourcePageUrl: `/sources/${encodeURIComponent(urn)}`,
          canonicalUrl:
            body?.canonicalUrl || (body?.doi ? `https://doi.org/${body.doi}` : `/sources/${encodeURIComponent(urn)}`),
        };

        const saved = database.upsertScholarlyWork(workRecord);
        send(201, {
          work: saved,
          citations: buildAllCitationStyles(saved),
          exports: buildAllCitationExports(saved),
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to save scholarly work") });
      }
    },
  );

  /**
   * POST /api/v1/references/local-pdf
   * Attaches or updates a locally stored PDF URL or local artifact ID on any scholarly work (by URN or work ID).
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/references",
      path: "/local-pdf",
      summary: "Attach a local PDF URL to a scholarly work",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          urn: { type: "string" },
          workId: { type: "number" },
          localPdfUrl: { type: "string", required: true },
          localArtifactId: { type: "number", nullable: true },
        },
      } as const,
      responses: {
        200: {
          description: "Updated scholarly work with local PDF",
          schema: {
            type: "object",
            properties: {
              work: { ...SCHOLARLY_WORK_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    async ({ body, res, send }) => {
      try {
        const rawUrn = String(body?.urn || body?.workId || "").trim();
        const localPdfUrl = String(body?.localPdfUrl || "").trim();
        const localArtifactId = body?.localArtifactId ? Number(body.localArtifactId) : null;

        if (!rawUrn || !localPdfUrl) {
          res.status(400).json({ error: "Both 'urn' and 'localPdfUrl' are required" });
          return;
        }

        if (!((localPdfUrl.startsWith("/") && !localPdfUrl.startsWith("//")) || /^https?:\/\//i.test(localPdfUrl))) {
          res.status(400).json({ error: "Invalid localPdfUrl: must be a relative path or http(s) URL" });
          return;
        }

        const work = await resolveUrnToWork(database, rawUrn);
        if (!work || !work.id) {
          res.status(404).json({ error: "Scholarly work not found" });
          return;
        }

        const updatedLocations = [
          {
            source: "ModelScript Local Instance Archive",
            hostType: "local_instance" as const,
            landingPageUrl: `/sources/${encodeURIComponent(work.urn)}`,
            pdfUrl: localPdfUrl,
            isOa: true,
            version: "publishedVersion",
          },
          ...(work.externalLocations || []).filter((l) => l.pdfUrl !== localPdfUrl),
        ];

        database.references.attachLocalPdfToWork(
          work.id,
          localPdfUrl,
          localArtifactId,
          JSON.stringify(updatedLocations),
        );

        const refreshed = lookupLocalWork(database, work.urn)!;
        send(200, { work: refreshed });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to attach local PDF to work") });
      }
    },
  );

  /**
   * POST /api/v1/references/import
   * Imports references from BibTeX text, RIS text, or an array of DOIs/URNs/OpenAlex IDs,
   * upserting them into `scholarly_works` and optionally adding them to the user's personal library.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/references",
      path: "/import",
      summary: "Import scholarly references from BibTeX, RIS, or identifiers",
      tags: ["references"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          bibtex: { type: "string" },
          ris: { type: "string" },
          content: { type: "string" },
          format: { type: "string" },
          identifiers: { type: "array", items: { type: "string" } },
          collectionId: { type: "number", nullable: true },
          addToLibrary: { type: "boolean" },
        },
      } as const,
      responses: {
        201: {
          description: "Imported scholarly works",
          schema: {
            type: "object",
            properties: {
              importedCount: { type: "number", required: true },
              works: { type: "array", required: true, items: SCHOLARLY_WORK_SCHEMA },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      try {
        const { bibtex, ris, content, format, collectionId, addToLibrary = true } = body || {};
        const rawIdentifiers: unknown = body?.identifiers;
        const importedWorks: ScholarlyWorkRecord[] = [];

        const bibtexPayload =
          typeof bibtex === "string" && bibtex.trim()
            ? bibtex
            : typeof content === "string" &&
                (!format || format === "bibtex" || format === "biblatex") &&
                content.includes("@")
              ? content
              : "";
        const risPayload =
          typeof ris === "string" && ris.trim()
            ? ris
            : typeof content === "string" && (format === "ris" || /^TY\s+-/m.test(content))
              ? content
              : "";

        if (bibtexPayload) {
          const parsed = parseBibtexToWorks(bibtexPayload);
          for (const w of parsed) {
            importedWorks.push(database.upsertScholarlyWork(w));
          }
        }

        if (risPayload) {
          const parsed = parseRisToWorks(risPayload);
          for (const w of parsed) {
            importedWorks.push(database.upsertScholarlyWork(w));
          }
        }

        if (Array.isArray(rawIdentifiers)) {
          for (const rawId of rawIdentifiers) {
            const resolved = await resolveUrnToWork(database, String(rawId));
            if (resolved) {
              importedWorks.push(resolved);
            }
          }
        } else if (typeof rawIdentifiers === "string" && rawIdentifiers.trim()) {
          const list = rawIdentifiers
            .split(/[\r\n,;\s]+/)
            .map((s) => s.trim())
            .filter(Boolean);
          for (const rawId of list) {
            const resolved = await resolveUrnToWork(database, rawId);
            if (resolved) {
              importedWorks.push(resolved);
            }
          }
        }

        if (addToLibrary && req.user?.id && importedWorks.length > 0) {
          const workIds = importedWorks.map((w) => w.id).filter((id): id is number => Boolean(id));
          database.references.bulkAddWorksToUserLibrary(
            req.user.id,
            workIds,
            collectionId ? Number(collectionId) : null,
          );
        }

        send(201, {
          importedCount: importedWorks.length,
          works: importedWorks,
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to import references") });
      }
    },
  );

  return router;
}
