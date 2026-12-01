// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LibraryDatabase } from "../../database.js";
import type {
  OpenAlexPartitionDbRow,
  ReferenceLibraryDbRow,
  ScholarlyWorkDbRow,
} from "../../database/repositories/references.js";
import {
  buildCitationKey,
  exportScholarlyCitations,
  fetchSingleOpenAlexWorkLive,
  formatScholarlyCitation,
  normalizeCitationUrn,
  resolveModelScriptEntityUrn,
  type CitationExportFormatId,
  type CitationStyleId,
  type ScholarlyAuthor,
  type ScholarlyConcept,
  type ScholarlyExternalLocation,
  type ScholarlyWorkRecord,
  type ScholarlyYearCount,
} from "../../services/openalex.js";

export const ALL_STYLES: CitationStyleId[] = [
  "apa",
  "mla",
  "ieee",
  "chicago",
  "harvard",
  "vancouver",
  "acm",
  "modelscript-urn",
];

export const ALL_EXPORTS: CitationExportFormatId[] = ["bibtex", "biblatex", "ris", "csl-json", "cff", "enw"];

export const SCHOLARLY_AUTHOR_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", required: true },
    given: { type: "string" },
    family: { type: "string" },
    openalexId: { type: "string" },
    orcid: { type: "string" },
    affiliation: { type: "string" },
    country: { type: "string" },
    username: { type: "string" },
  },
} as const;

export const SCHOLARLY_EXTERNAL_LOCATION_SCHEMA = {
  type: "object",
  properties: {
    source: { type: "string", required: true },
    hostType: {
      type: "string",
      enum: ["publisher", "repository", "preprint", "aggregator", "local_instance"] as const,
      required: true,
    },
    landingPageUrl: { type: "string" },
    pdfUrl: { type: "string" },
    isOa: { type: "boolean" },
    version: { type: "string" },
    license: { type: "string" },
  },
} as const;

export const SCHOLARLY_CONCEPT_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", required: true },
    openalexId: { type: "string" },
    wikidata: { type: "string" },
    level: { type: "number" },
    score: { type: "number" },
  },
} as const;

export const SCHOLARLY_YEAR_COUNT_SCHEMA = {
  type: "object",
  properties: {
    year: { type: "number", required: true },
    cited_by_count: { type: "number", required: true },
  },
} as const;

export const SCHOLARLY_WORK_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number" },
    urn: { type: "string", required: true },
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
    title: { type: "string", required: true },
    subtitle: { type: "string", nullable: true },
    abstract: { type: "string", nullable: true },
    workType: { type: "string", required: true },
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
    isOa: { type: "boolean", required: true },
    oaStatus: {
      type: "string",
      enum: ["gold", "green", "hybrid", "bronze", "closed", "local"] as const,
      nullable: true,
    },
    oaUrl: { type: "string", nullable: true },
    localPdfUrl: { type: "string", nullable: true },
    localArtifactId: { type: "number", nullable: true },
    externalLocations: { type: "array", required: true, items: SCHOLARLY_EXTERNAL_LOCATION_SCHEMA },
    authors: { type: "array", required: true, items: SCHOLARLY_AUTHOR_SCHEMA },
    concepts: { type: "array", required: true, items: SCHOLARLY_CONCEPT_SCHEMA },
    citedByCount: { type: "number", required: true },
    referencesCount: { type: "number", required: true },
    countsByYear: { type: "array", required: true, items: SCHOLARLY_YEAR_COUNT_SCHEMA },
    referencedUrns: { type: "array", required: true, items: { type: "string" } },
    relatedUrns: { type: "array", required: true, items: { type: "string" } },
    citationKey: { type: "string", required: true },
    sourcePageUrl: { type: "string", required: true },
    canonicalUrl: { type: "string", nullable: true },
    fwci: { type: "number", nullable: true },
    partitionUrl: { type: "string", nullable: true },
    createdAt: { type: "string" },
    updatedAt: { type: "string" },
  },
} as const;

export const RESOLVED_SOURCE_RESPONSE_SCHEMA = {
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
} as const;

export const OPENALEX_S3_PARTITION_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    entityType: { type: "string", required: true },
    s3Url: { type: "string", required: true },
    httpsUrl: { type: "string", required: true },
    updatedDate: { type: "string", required: true, nullable: true },
    partName: { type: "string", required: true },
    contentLength: { type: "number", required: true },
    recordCount: { type: "number", required: true },
    status: { type: "string", enum: ["unloaded", "loading", "loaded", "error"] as const, required: true },
    importedCount: { type: "number", required: true },
    scannedCount: { type: "number", required: true },
    skippedCount: { type: "number", required: true },
    filterConfig: { type: "object", required: true, properties: {}, additionalProperties: true },
    lastLoadedAt: { type: "string", required: true, nullable: true },
    lastDurationMs: { type: "number", required: true, nullable: true },
    errorMessage: { type: "string", required: true, nullable: true },
    createdAt: { type: "string", nullable: true },
    updatedAt: { type: "string", nullable: true },
  },
} as const;

export const OPENALEX_S3_MANIFEST_ENTRY_SCHEMA = {
  type: "object",
  properties: {
    s3Url: { type: "string", required: true },
    httpsUrl: { type: "string", required: true },
    updatedDate: { type: "string", required: true, nullable: true },
    partName: { type: "string", required: true },
    contentLength: { type: "number", required: true },
    recordCount: { type: "number", required: true },
  },
} as const;

export const OPENALEX_INGEST_RESULT_SCHEMA = {
  type: "object",
  properties: {
    source: { type: "string", required: true },
    scannedCount: { type: "number", required: true },
    importedCount: { type: "number", required: true },
    skippedCount: { type: "number", required: true },
    durationMs: { type: "number", required: true },
    sampleUrns: { type: "array", required: true, items: { type: "string" } },
  },
} as const;

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export type { OpenAlexPartitionDbRow, ReferenceLibraryDbRow, ScholarlyWorkDbRow };

export function mapDbRowToWork(row: unknown): ScholarlyWorkRecord & {
  pdfLocations: Array<{
    source: string;
    hostType: string;
    url: string;
    pdfUrl?: string | undefined;
    landingPageUrl?: string | undefined;
    isOa?: boolean | undefined;
    isLocal: boolean;
    version?: string | undefined;
    license?: string | undefined;
  }>;
  openAccessUrl: string | null;
  venue: string | null;
} {
  const r = (row || {}) as ScholarlyWorkDbRow;
  const urn = String(r.urn);
  const externalLocations = safeJsonParse<ScholarlyExternalLocation[]>(r.external_locations_json, []);
  const localPdfUrl = r.local_pdf_url ? String(r.local_pdf_url) : null;

  // Ensure if localPdfUrl is present on the record, it is also represented in externalLocations
  if (localPdfUrl && !externalLocations.some((l) => l.hostType === "local_instance" && l.pdfUrl === localPdfUrl)) {
    externalLocations.unshift({
      source: "ModelScript Local Instance Archive",
      hostType: "local_instance",
      landingPageUrl: `/sources/${encodeURIComponent(urn)}`,
      pdfUrl: localPdfUrl,
      isOa: true,
      version: "publishedVersion",
    });
  }

  const pdfLocations = externalLocations.map((loc) => ({
    ...loc,
    url: loc.pdfUrl || loc.landingPageUrl || "",
    isLocal: loc.hostType === "local_instance",
  }));

  return {
    id: Number(r.id),
    urn,
    openalexId: r.openalex_id || null,
    doi: r.doi || null,
    arxivId: r.arxiv_id || null,
    pmid: r.pmid || null,
    isbn: r.isbn || null,
    modelscriptEntityType: r.modelscript_entity_type || "work",
    modelscriptEntityId: r.modelscript_entity_id || null,
    title: String(r.title || "Untitled"),
    subtitle: r.subtitle || null,
    abstract: r.abstract || null,
    workType: String(r.work_type || "article"),
    publicationYear: r.publication_year ? Number(r.publication_year) : null,
    publicationDate: r.publication_date || null,
    venueName: r.venue_name || null,
    venue: r.venue_name || null,
    venueIssn: r.venue_issn || null,
    publisher: r.publisher || null,
    volume: r.volume || null,
    issue: r.issue || null,
    pages: r.pages || null,
    language: r.language || "en",
    license: r.license || null,
    isOa: Boolean(r.is_oa),
    oaStatus: r.oa_status || null,
    oaUrl: r.oa_url || null,
    openAccessUrl: r.oa_url || localPdfUrl || null,
    localPdfUrl,
    localArtifactId: r.local_artifact_id ? Number(r.local_artifact_id) : null,
    externalLocations,
    pdfLocations,
    authors: safeJsonParse<ScholarlyAuthor[]>(r.authors_json, []),
    concepts: safeJsonParse<ScholarlyConcept[]>(r.concepts_json, []),
    citedByCount: Number(r.cited_by_count || 0),
    referencesCount: Number(r.references_count || 0),
    countsByYear: safeJsonParse<ScholarlyYearCount[]>(r.counts_by_year_json, []),
    referencedUrns: safeJsonParse<string[]>(r.referenced_urns_json, []),
    relatedUrns: safeJsonParse<string[]>(r.related_urns_json, []),
    citationKey: String(r.citation_key || "modelscript"),
    sourcePageUrl: `/sources/${encodeURIComponent(urn)}`,
    canonicalUrl: r.canonical_url || `/sources/${encodeURIComponent(urn)}`,
    fwci: typeof r.fwci === "number" ? r.fwci : null,
    partitionUrl: r.partition_url || null,
    createdAt: r.created_at || undefined,
    updatedAt: r.updated_at || undefined,
  };
}

export function buildAllCitationStyles(work: ScholarlyWorkRecord): Record<CitationStyleId, string> {
  return {
    apa: formatScholarlyCitation(work, "apa"),
    mla: formatScholarlyCitation(work, "mla"),
    ieee: formatScholarlyCitation(work, "ieee"),
    chicago: formatScholarlyCitation(work, "chicago"),
    harvard: formatScholarlyCitation(work, "harvard"),
    vancouver: formatScholarlyCitation(work, "vancouver"),
    acm: formatScholarlyCitation(work, "acm"),
    "modelscript-urn": formatScholarlyCitation(work, "modelscript-urn"),
  };
}

export function buildAllCitationExports(work: ScholarlyWorkRecord): Record<CitationExportFormatId, string> {
  return {
    bibtex: exportScholarlyCitations([work], "bibtex"),
    biblatex: exportScholarlyCitations([work], "biblatex"),
    ris: exportScholarlyCitations([work], "ris"),
    "csl-json": exportScholarlyCitations([work], "csl-json"),
    cff: exportScholarlyCitations([work], "cff"),
    enw: exportScholarlyCitations([work], "enw"),
  };
}

/**
 * Looks up a work in `openalex.db` by URN, DOI, ArXiv ID, OpenAlex ID, PMID, ISBN, or citation key.
 */
export function lookupLocalWork(database: LibraryDatabase, rawIdentifier: string): ScholarlyWorkRecord | null {
  const norm = normalizeCitationUrn(rawIdentifier);
  const rawClean = String(rawIdentifier || "")
    .trim()
    .replace(/^\/?sources\//i, "");

  // Direct numeric ID lookup if rawClean is an integer
  if (/^\d+$/.test(rawClean)) {
    const byId = database.references.getScholarlyWorkById(Number(rawClean));
    if (byId) return mapDbRowToWork(byId);
  }

  const strippedDoi = norm.startsWith("urn:doi:") ? norm.slice("urn:doi:".length) : rawClean.replace(/^doi:/i, "");
  const strippedOa = norm.startsWith("urn:openalex:")
    ? norm.slice("urn:openalex:".length)
    : rawClean.replace(/^openalex:/i, "");
  const strippedArxiv = norm.startsWith("urn:arxiv:")
    ? norm.slice("urn:arxiv:".length)
    : rawClean.replace(/^arxiv:/i, "");
  const strippedCiteKey = norm.startsWith("urn:cite:") ? norm.slice("urn:cite:".length) : rawClean;

  const row = database.references.findScholarlyWorkByIdentifiers({
    urn: norm,
    openalexId: strippedOa,
    doi: strippedDoi,
    arxivId: strippedArxiv,
    citationKey: strippedCiteKey,
  });

  if (row) return mapDbRowToWork(row);
  return null;
}

/**
 * Resolves any URN or identifier into a `ScholarlyWorkRecord` (checking `openalex.db`, ModelScript entities,
 * live OpenAlex if explicitly enabled, or synthesizing a structured catalog entry for custom URNs/DOIs/ArXiv IDs).
 */
export async function resolveUrnToWork(database: LibraryDatabase, rawUrn: string): Promise<ScholarlyWorkRecord | null> {
  if (!rawUrn || !String(rawUrn).trim()) return null;
  const norm = normalizeCitationUrn(rawUrn);

  // 1. Check dedicated openalex.db scholarly_works first
  const existing = lookupLocalWork(database, rawUrn);
  if (existing) {
    return existing;
  }

  // 2. Check if it's an ModelScript entity URN (post, package, artifact, repo, job, solution)
  if (norm.startsWith("urn:modelscript:")) {
    const entityWork = resolveModelScriptEntityUrn(database, norm);
    if (entityWork) {
      return entityWork;
    }
  }

  // 3. Try live OpenAlex API resolution if explicitly enabled
  const liveWork = await fetchSingleOpenAlexWorkLive(norm);
  if (liveWork) {
    return database.upsertScholarlyWork(liveWork);
  }

  // 4. Synthesize a structured catalog record for valid external identifiers (DOI, ArXiv, OpenAlex, PMID, ISBN, or cite key)
  if (norm.startsWith("urn:doi:")) {
    const doi = norm.slice("urn:doi:".length);
    const pubYear = new Date().getFullYear();
    const synth: ScholarlyWorkRecord = {
      urn: norm,
      doi,
      title: `Scholarly Publication (${doi})`,
      subtitle: "Resolved Digital Object Identifier (DOI) Source",
      abstract: `Bibliographic source record for DOI ${doi}. Full text and publisher metadata are accessible via the external resolver links below or by attaching a local PDF copy to this ModelScript instance.`,
      workType: "article",
      publicationYear: pubYear,
      publicationDate: `${pubYear}-01-01`,
      venueName: "External Scholarly Venue (DOI)",
      publisher: "DOI Registration Agency",
      isOa: false,
      oaStatus: "closed",
      externalLocations: [
        {
          source: "DOI.org Official Resolver",
          hostType: "publisher",
          landingPageUrl: `https://doi.org/${doi}`,
          isOa: false,
          version: "publishedVersion",
        },
        {
          source: "OpenAlex DOI Lookup",
          hostType: "aggregator",
          landingPageUrl: `https://openalex.org/works?filter=doi:${encodeURIComponent(doi)}`,
          isOa: true,
        },
      ],
      authors: [{ name: "Referenced Author(s)" }],
      concepts: [{ name: "Scholarly Reference", level: 1, score: 0.85 }],
      citedByCount: 0,
      referencesCount: 0,
      countsByYear: [],
      referencedUrns: [],
      relatedUrns: [],
      citationKey: buildCitationKey([{ name: "doi" }], pubYear, doi),
      sourcePageUrl: `/sources/${encodeURIComponent(norm)}`,
      canonicalUrl: `https://doi.org/${doi}`,
    };
    return database.upsertScholarlyWork(synth);
  }

  if (norm.startsWith("urn:arxiv:")) {
    const arxivId = norm.slice("urn:arxiv:".length);
    const yearPrefix = arxivId.match(/^(\d{2})(\d{2})\./);
    const pubYear = yearPrefix ? 2000 + Number(yearPrefix[1]) : new Date().getFullYear();
    const pdfUrl = `https://arxiv.org/pdf/${arxivId}.pdf`;
    const absUrl = `https://arxiv.org/abs/${arxivId}`;
    const synth: ScholarlyWorkRecord = {
      urn: norm,
      arxivId,
      title: `arXiv Preprint (${arxivId})`,
      subtitle: "Open-Access e-Print Archive Source",
      abstract: `Open-access preprint hosted on Cornell University arXiv (${arxivId}). Direct PDF download and abstract landing page are available below.`,
      workType: "preprint",
      publicationYear: pubYear,
      publicationDate: `${pubYear}-01-01`,
      venueName: "arXiv",
      publisher: "Cornell University Library",
      isOa: true,
      oaStatus: "green",
      oaUrl: pdfUrl,
      externalLocations: [
        {
          source: "arXiv Open Access Preprint Server",
          hostType: "preprint",
          landingPageUrl: absUrl,
          pdfUrl,
          isOa: true,
          version: "submittedVersion",
        },
      ],
      authors: [{ name: "arXiv Author(s)" }],
      concepts: [{ name: "Preprint", level: 1, score: 0.9 }],
      citedByCount: 0,
      referencesCount: 0,
      countsByYear: [],
      referencedUrns: [],
      relatedUrns: [],
      citationKey: `arxiv${arxivId.replace(/[^a-zA-Z0-9]/g, "")}`,
      sourcePageUrl: `/sources/${encodeURIComponent(norm)}`,
      canonicalUrl: absUrl,
    };
    return database.upsertScholarlyWork(synth);
  }

  if (norm.startsWith("urn:openalex:")) {
    const oaId = norm.slice("urn:openalex:".length);
    const pubYear = new Date().getFullYear();
    const synth: ScholarlyWorkRecord = {
      urn: norm,
      openalexId: oaId,
      title: `OpenAlex Scholarly Work (${oaId})`,
      subtitle: "OpenAlex Global Research Catalog Entry",
      abstract: `Indexed scholarly work ${oaId} from the OpenAlex research catalog.`,
      workType: "article",
      publicationYear: pubYear,
      publicationDate: `${pubYear}-01-01`,
      venueName: "OpenAlex Catalog",
      publisher: "OurResearch",
      isOa: true,
      oaStatus: "green",
      oaUrl: `https://openalex.org/${oaId}`,
      externalLocations: [
        {
          source: "OpenAlex Work Landing Page",
          hostType: "aggregator",
          landingPageUrl: `https://openalex.org/${oaId}`,
          isOa: true,
        },
      ],
      authors: [{ name: "OpenAlex Indexed Author(s)" }],
      concepts: [{ name: "OpenAlex Work", level: 1, score: 0.9 }],
      citedByCount: 0,
      referencesCount: 0,
      countsByYear: [],
      referencedUrns: [],
      relatedUrns: [],
      citationKey: oaId.toLowerCase(),
      sourcePageUrl: `/sources/${encodeURIComponent(norm)}`,
      canonicalUrl: `https://openalex.org/${oaId}`,
    };
    return database.upsertScholarlyWork(synth);
  }

  if (norm.startsWith("urn:cite:") || norm.startsWith("urn:pmid:") || norm.startsWith("urn:isbn:")) {
    const shortId = norm.split(":").slice(2).join(":");
    const pubYear = Number((shortId.match(/\d{4}/) || [])[0]) || new Date().getFullYear();
    const synth: ScholarlyWorkRecord = {
      urn: norm,
      pmid: norm.startsWith("urn:pmid:") ? shortId : null,
      isbn: norm.startsWith("urn:isbn:") ? shortId : null,
      title: `Referenced Source (${shortId})`,
      subtitle: `Citation Identifier ${norm}`,
      abstract: `Catalog entry automatically resolved for citation identifier ${norm}.`,
      workType: norm.startsWith("urn:isbn:") ? "book" : "article",
      publicationYear: pubYear,
      publicationDate: `${pubYear}-01-01`,
      venueName: "Scholarly Reference Catalog",
      publisher: "ModelScript Reference Manager",
      isOa: false,
      oaStatus: "closed",
      externalLocations: norm.startsWith("urn:pmid:")
        ? [
            {
              source: "PubMed (NCBI)",
              hostType: "aggregator",
              landingPageUrl: `https://pubmed.ncbi.nlm.nih.gov/${shortId}/`,
              isOa: false,
            },
          ]
        : [],
      authors: [{ name: shortId.replace(/\d+.*$/, "") || "Referenced Author" }],
      concepts: [],
      citedByCount: 0,
      referencesCount: 0,
      countsByYear: [],
      referencedUrns: [],
      relatedUrns: [],
      citationKey: shortId.replace(/[^a-zA-Z0-9_-]/g, "") || "ref",
      sourcePageUrl: `/sources/${encodeURIComponent(norm)}`,
      canonicalUrl: `/sources/${encodeURIComponent(norm)}`,
    };
    return database.upsertScholarlyWork(synth);
  }

  return null;
}
