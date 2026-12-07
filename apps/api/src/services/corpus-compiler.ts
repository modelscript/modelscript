// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Umbrella Corpus Package Compiler & AI Lab Exports.
 *
 * Compiles federated wiki articles, branched Q&A threads, opted-in chat cluster
 * variants, and RLVR tasks into deterministic, decontaminated, license-audited
 * pretrain / sft / dpo / rlvr-train / rlvr-eval corpus releases.
 */

import crypto from "node:crypto";
import type { LibraryDatabase } from "../database.js";
import type {
  CorpusDecontaminationReport,
  CorpusLockEntry,
  CorpusMixtureSpec,
  CorpusPhase,
  CorpusReleaseRecord,
  CorpusSplit,
  DpoRole,
  QaBranchOutcome,
  WikiTier,
} from "./encyclopedia-types.js";
import { recordProvenanceNode } from "./provenance-attribution.js";

export const WIKI_TIER_RANK: Record<WikiTier, number> = {
  virtual: 0,
  draft: 1,
  compiled: 2,
  peer_reviewed: 3,
  gold: 4,
};

export function getWikiTierRank(tier: WikiTier): number {
  return WIKI_TIER_RANK[tier] ?? 0;
}

export function meetsMinTier(tier: WikiTier, minTier?: WikiTier): boolean {
  if (!minTier) return true;
  return getWikiTierRank(tier) >= getWikiTierRank(minTier);
}

export interface ChatMlMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface CompiledCorpusRow {
  id: string;
  kind: string;
  domain: string;
  split: CorpusSplit;
  license: string;
  tokenCount: number;
  text?: string;
  [key: string]: unknown;
}

export interface CorpusMixturePreview {
  rowCount: number;
  tokenCount: number;
  variantCount: number;
  licenseSummary: Record<string, number>;
  domains: string[];
  excludedModelCount: number;
  decontamReport: CorpusDecontaminationReport;
  sampleRows: CompiledCorpusRow[];
}

export interface CompileCorpusReleaseResult {
  release: CorpusReleaseRecord;
  rows: CompiledCorpusRow[];
  canonicalJsonl: string;
  variantsJsonl: string;
  dpoJsonl: string;
}

export type CorpusExportFormat = "jsonl" | "manifest" | "lockfile" | "webdataset" | "columnar";

export interface ColumnarSchemaField {
  name: string;
  type: "string" | "int64" | "float64" | "boolean" | "json" | "null";
}

export interface ColumnarPayload {
  format: "modelscript.columnar.v1";
  rowCount: number;
  schema: ColumnarSchemaField[];
  columns: Record<string, unknown[]>;
}

export interface ExportCorpusReleaseResult {
  release: CorpusReleaseRecord;
  format: CorpusExportFormat;
  split?: "canonical" | "variants" | "dpo";
  contentType: string;
  filename: string;
  data: unknown;
  body: string | Buffer;
  sha256: string;
}

interface RawWikiArticleRow {
  slug: string;
  space_id: string | null;
  space_namespace: string | null;
  space_slug: string | null;
  file_path: string;
  commit_sha: string;
  title: string;
  summary: string | null;
  domain: string;
  body_md: string;
  split: CorpusSplit;
  tier: WikiTier;
  license: string;
  token_count: number;
  density_score: number;
  content_sha256: string;
  citations_json: string;
  is_ai_assisted: number;
  updated_at: string;
}

interface RawQaThreadRow {
  id: string;
  wiki_slug: string | null;
  domain: string;
  space_id: string | null;
  title: string;
  body_md: string;
  mre_code: string | null;
  dialect: string;
  tags_json: string;
  status: string;
  accepted_answer_id: string | null;
  graduated_commit_sha: string | null;
  graduated_eco_id: string | null;
  author_id: number | null;
  upvotes: number;
  variant_count: number;
  split: CorpusSplit;
  source_models_json: string;
  created_at: string;
  updated_at: string;
}

interface RawQaBranchRow {
  id: string;
  thread_id: string;
  parent_branch_id: string | null;
  branch_title: string;
  question_delta_md: string;
  answer_md: string;
  code_patch: string | null;
  verification_gate_json: string | null;
  outcome: QaBranchOutcome;
  author_id: number | null;
  upvotes: number;
  created_at: string;
}

interface RawQaAnswerRow {
  id: string;
  thread_id: string;
  branch_id: string | null;
  body_md: string;
  code_patch: string | null;
  author_id: number | null;
  is_accepted: number;
  is_compiler_verified: number;
  gate_certificate_json: string | null;
  upvotes: number;
  downvotes: number;
  dpo_role: DpoRole;
  created_at: string;
}

interface RawChatVariantRow {
  id: number;
  cluster_id: string;
  canonical_qa_id: string | null;
  branch_id: string | null;
  trace_id: string;
  redacted_prompt: string;
  redacted_response: string | null;
  error_context: string | null;
  outcome: string;
  source_model: string | null;
  tenant_scope: string;
  allow_training_opt_in: number;
  similarity_score: number;
  created_at: string;
}

interface RawRlvrCertRow {
  certificate_id: string;
  env_id: string;
  model_id: string;
  seed: number;
  reward: number;
  hard_pass: number;
  certificate_json: string;
  payload_json: string;
  timestamp_ms: number;
}

interface RawCorpusReleaseRow {
  id: string;
  package_name: string;
  version: string;
  phase: CorpusPhase;
  lockfile_json: string;
  license_summary_json: string;
  artifact_manifest_json: string;
  decontam_report_json: string;
  row_count: number;
  token_count: number;
  created_at: string;
}

function sha256Hex(input: string | Buffer): string {
  if (Buffer.isBuffer(input)) {
    return crypto.createHash("sha256").update(input).digest("hex");
  }
  return crypto.createHash("sha256").update(input, "utf8").digest("hex");
}

function safeParseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  const words = trimmed.split(/\s+/).length;
  return Math.max(1, Math.ceil(words * 1.3));
}

function slugifyHeading(heading: string): string {
  return heading
    .replace(/\{#([^}]+)\}\s*$/, "$1")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function extractHeadingSections(markdown: string): Map<string, string> {
  const sections = new Map<string, string>();
  const lines = markdown.split(/\r?\n/);

  interface HeadingPos {
    slug: string;
    level: number;
    lineIndex: number;
  }

  const headings: HeadingPos[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const level = match[1]!.length;
    const rawHeading = match[2]!;
    const explicitIdMatch = /\{#([^}]+)\}\s*$/.exec(rawHeading);
    const slug = explicitIdMatch ? slugifyHeading(explicitIdMatch[1]!) : slugifyHeading(rawHeading);
    if (slug) {
      headings.push({ slug, level, lineIndex: i });
    }
  }

  for (let i = 0; i < headings.length; i++) {
    const curr = headings[i]!;
    let endLine = lines.length;
    for (let j = i + 1; j < headings.length; j++) {
      if (headings[j]!.level <= curr.level) {
        endLine = headings[j]!.lineIndex;
        break;
      }
    }
    const sectionText = lines.slice(curr.lineIndex, endLine).join("\n").trim();
    if (!sections.has(curr.slug)) {
      sections.set(curr.slug, sectionText);
    }
  }

  return sections;
}

function extractAnchorSection(markdown: string, anchor: string): string | null {
  const targetSlug = slugifyHeading(anchor);
  if (!targetSlug) return null;
  const sections = extractHeadingSections(markdown);
  const exact = sections.get(targetSlug);
  if (exact !== undefined) return exact;
  for (const [slug, content] of sections.entries()) {
    if (slug.startsWith(targetSlug) || slug.includes(targetSlug)) {
      return content;
    }
  }
  return null;
}

const WIKI_TRANSCLUSION_RE = /!\[\[wiki:([^\]]+)\]\]/g;

interface ParsedWikiDirective {
  raw: string;
  ref: string;
  anchor: string | null;
  pinnedVersion: string | null;
}

function parseWikiDirective(raw: string, inner: string): ParsedWikiDirective {
  const [targetPart = ""] = inner.split("|");
  const hashIdx = targetPart.indexOf("#");
  const refAndVersion = (hashIdx >= 0 ? targetPart.slice(0, hashIdx) : targetPart).trim();
  const anchor = hashIdx >= 0 ? targetPart.slice(hashIdx + 1).trim() || null : null;

  const atIdx = refAndVersion.lastIndexOf("@");
  const ref = (atIdx > 0 ? refAndVersion.slice(0, atIdx) : refAndVersion).trim();
  const pinnedVersion = atIdx > 0 ? refAndVersion.slice(atIdx + 1).trim() || null : null;

  return { raw, ref, anchor, pinnedVersion };
}

function normalizeFilterSet(values?: string[]): Set<string> | null {
  if (!values || values.length === 0) return null;
  const normalized = values.map((v) => v.trim().toLowerCase()).filter(Boolean);
  return normalized.length > 0 ? new Set(normalized) : null;
}

function matchesDomain(domain: string, allowedDomains: Set<string> | null): boolean {
  if (!allowedDomains) return true;
  return allowedDomains.has(domain.trim().toLowerCase());
}

function matchesLicense(license: string, allowedLicenses: Set<string> | null): boolean {
  if (!allowedLicenses) return true;
  return allowedLicenses.has(license.trim().toLowerCase());
}

function hasExcludedModel(models: string[], excludedModels: Set<string> | null): boolean {
  if (!excludedModels || models.length === 0) return false;
  return models.some((m) => excludedModels.has(m.trim().toLowerCase()));
}

function normalizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

function extractWordNgrams(words: string[], n: number): string[] {
  if (words.length < n || n <= 0) return [];
  const out: string[] = [];
  for (let i = 0; i <= words.length - n; i++) {
    out.push(words.slice(i, i + n).join(" "));
  }
  return out;
}

interface DecontaminationIndex {
  checkedEvalCount: number;
  eval13Grams: Set<string>;
  eval5Grams: Set<string>;
  evalShortPhrases: Set<string>;
}

const DECONTAM_PRIMARY_NGRAM = 13;
const DECONTAM_FALLBACK_NGRAM = 5;
const DECONTAM_SHORT_TEXT_THRESHOLD = 20;

/**
 * Builds a normalized 13-gram shingle index (with 5-gram fallback for short texts < 20 words)
 * over all `rlvr-eval-heldout` articles, Q&A threads/answers/branches, and linked chat variants.
 */
export function buildDecontaminationIndex(database: LibraryDatabase): DecontaminationIndex {
  const eval13Grams = new Set<string>();
  const eval5Grams = new Set<string>();
  const evalShortPhrases = new Set<string>();
  let checkedEvalCount = 0;

  const indexText = (text: string | null | undefined) => {
    if (!text) return;
    const words = normalizeWords(text);
    if (words.length === 0) return;

    if (words.length >= DECONTAM_PRIMARY_NGRAM) {
      for (const gram of extractWordNgrams(words, DECONTAM_PRIMARY_NGRAM)) {
        eval13Grams.add(gram);
      }
    }
    if (words.length < DECONTAM_SHORT_TEXT_THRESHOLD) {
      if (words.length >= DECONTAM_FALLBACK_NGRAM) {
        for (const gram of extractWordNgrams(words, DECONTAM_FALLBACK_NGRAM)) {
          eval5Grams.add(gram);
        }
      } else {
        evalShortPhrases.add(words.join(" "));
      }
    }
  };

  const evalArticles = database.db
    .prepare(`SELECT slug, title, summary, body_md FROM wiki_articles WHERE split = 'rlvr-eval-heldout'`)
    .all() as Array<{ slug: string; title: string; summary: string | null; body_md: string }>;

  for (const art of evalArticles) {
    checkedEvalCount++;
    indexText(art.title);
    indexText(art.summary);
    indexText(art.body_md);
    indexText(`${art.title}\n${art.body_md}`);
  }

  const evalThreads = database.db
    .prepare(`SELECT id, title, body_md, mre_code FROM qa_threads WHERE split = 'rlvr-eval-heldout'`)
    .all() as Array<{ id: string; title: string; body_md: string; mre_code: string | null }>;

  for (const thread of evalThreads) {
    checkedEvalCount++;
    indexText(thread.title);
    indexText(thread.body_md);
    indexText(thread.mre_code);
    indexText(`${thread.title}\n${thread.body_md}`);

    const answers = database.db
      .prepare(`SELECT body_md, code_patch FROM qa_answers WHERE thread_id = ?`)
      .all(thread.id) as Array<{ body_md: string; code_patch: string | null }>;
    for (const ans of answers) {
      indexText(ans.body_md);
      indexText(ans.code_patch);
    }

    const branches = database.db
      .prepare(`SELECT question_delta_md, answer_md, code_patch FROM qa_branches WHERE thread_id = ?`)
      .all(thread.id) as Array<{ question_delta_md: string; answer_md: string; code_patch: string | null }>;
    for (const br of branches) {
      indexText(br.question_delta_md);
      indexText(br.answer_md);
      indexText(br.code_patch);
    }
  }

  const evalVariants = database.db
    .prepare(
      `SELECT v.redacted_prompt, v.redacted_response, v.error_context
       FROM chat_cluster_variants v
       INNER JOIN qa_threads t ON t.id = v.canonical_qa_id
       WHERE t.split = 'rlvr-eval-heldout'`,
    )
    .all() as Array<{
    redacted_prompt: string;
    redacted_response: string | null;
    error_context: string | null;
  }>;

  for (const v of evalVariants) {
    checkedEvalCount++;
    indexText(v.redacted_prompt);
    indexText(v.redacted_response);
    indexText(v.error_context);
  }

  return {
    checkedEvalCount,
    eval13Grams,
    eval5Grams,
    evalShortPhrases,
  };
}

function isContaminatedText(text: string, index: DecontaminationIndex): boolean {
  const words = normalizeWords(text);
  if (words.length === 0) return false;

  if (index.eval13Grams.size > 0 && words.length >= DECONTAM_PRIMARY_NGRAM) {
    for (const gram of extractWordNgrams(words, DECONTAM_PRIMARY_NGRAM)) {
      if (index.eval13Grams.has(gram)) return true;
    }
  }

  if (index.eval5Grams.size > 0 && words.length >= DECONTAM_FALLBACK_NGRAM) {
    for (const gram of extractWordNgrams(words, DECONTAM_FALLBACK_NGRAM)) {
      if (index.eval5Grams.has(gram)) return true;
    }
  }

  if (index.evalShortPhrases.size > 0) {
    const normalizedJoined = ` ${words.join(" ")} `;
    for (const phrase of index.evalShortPhrases) {
      if (normalizedJoined.includes(` ${phrase} `)) return true;
    }
  }

  return false;
}

function runDecontaminationPass<T extends CompiledCorpusRow>(
  database: LibraryDatabase,
  phase: CorpusPhase,
  candidates: T[],
): { cleanRows: T[]; report: CorpusDecontaminationReport } {
  const index = buildDecontaminationIndex(database);

  if (phase === "rlvr-eval") {
    return {
      cleanRows: candidates,
      report: {
        checkedEvalCount: index.checkedEvalCount,
        candidateCount: candidates.length,
        quarantinedCount: 0,
        quarantinedIds: [],
        contaminationRate: 0,
        ngramSize: DECONTAM_PRIMARY_NGRAM,
      },
    };
  }

  const quarantinedIds: string[] = [];
  const quarantinedSet = new Set<string>();
  const cleanRows: T[] = [];

  for (const row of candidates) {
    const textsToCheck: string[] = [];
    if (typeof row.text === "string") textsToCheck.push(row.text);
    if (typeof row["bodyMd"] === "string") textsToCheck.push(row["bodyMd"]);
    if (typeof row["prompt"] === "string") textsToCheck.push(row["prompt"]);
    if (typeof row["chosen"] === "string") textsToCheck.push(row["chosen"]);
    if (typeof row["rejected"] === "string") textsToCheck.push(row["rejected"]);
    if (typeof row["referenceSolution"] === "string") textsToCheck.push(row["referenceSolution"]);
    if (Array.isArray(row["messages"])) {
      const joinedMessages: string[] = [];
      for (const msg of row["messages"] as Array<{ content?: unknown }>) {
        if (typeof msg?.content === "string") {
          textsToCheck.push(msg.content);
          joinedMessages.push(msg.content);
        }
      }
      if (joinedMessages.length > 0) {
        textsToCheck.push(joinedMessages.join("\n"));
      }
    }

    const hit = textsToCheck.some((t) => isContaminatedText(t, index));
    if (hit) {
      if (!quarantinedSet.has(row.id)) {
        quarantinedSet.add(row.id);
        quarantinedIds.push(row.id);
      }
    } else {
      cleanRows.push(row);
    }
  }

  const candidateCount = candidates.length;
  const quarantinedCount = quarantinedIds.length;
  return {
    cleanRows,
    report: {
      checkedEvalCount: index.checkedEvalCount,
      candidateCount,
      quarantinedCount,
      quarantinedIds,
      contaminationRate: candidateCount > 0 ? quarantinedCount / candidateCount : 0,
      ngramSize: DECONTAM_PRIMARY_NGRAM,
    },
  };
}

interface InternalCompilationArtifacts {
  rows: CompiledCorpusRow[];
  canonicalRows: CompiledCorpusRow[];
  variantRows: CompiledCorpusRow[];
  dpoRows: CompiledCorpusRow[];
  lockfile: CorpusLockEntry[];
  excludedModelCount: number;
  decontamReport: CorpusDecontaminationReport;
  licenseSummary: Record<string, number>;
  domains: string[];
  tokenCount: number;
}

function buildPretrainCandidates(
  database: LibraryDatabase,
  spec: CorpusMixtureSpec,
): { rows: CompiledCorpusRow[]; lockfile: CorpusLockEntry[] } {
  const allowedDomains = normalizeFilterSet(spec.domains);
  const allowedLicenses = normalizeFilterSet(spec.allowedLicenses);
  const deduplicate = spec.deduplicateTransclusions !== false;

  const allArticles = database.db.prepare(`SELECT * FROM wiki_articles ORDER BY slug ASC`).all() as RawWikiArticleRow[];

  const byLookupKey = new Map<string, RawWikiArticleRow>();
  for (const art of allArticles) {
    byLookupKey.set(art.slug, art);
    if (art.space_namespace && art.space_slug) {
      byLookupKey.set(`${art.space_namespace}/${art.space_slug}`, art);
    }
    if (art.file_path && !byLookupKey.has(art.file_path)) {
      byLookupKey.set(art.file_path, art);
    }
  }

  const selectedArticles = allArticles.filter(
    (art) =>
      art.split === "pretrain" &&
      meetsMinTier(art.tier, spec.minTier) &&
      matchesDomain(art.domain, allowedDomains) &&
      matchesLicense(art.license, allowedLicenses),
  );

  // Order articles so referenced/canonical targets with no outgoing transclusions are processed
  // before articles that transclude them, ensuring canonical homes emit full-text once.
  const orderedArticles = [...selectedArticles].sort((a, b) => {
    const aHasTransclusion = WIKI_TRANSCLUSION_RE.test(a.body_md);
    WIKI_TRANSCLUSION_RE.lastIndex = 0;
    const bHasTransclusion = WIKI_TRANSCLUSION_RE.test(b.body_md);
    WIKI_TRANSCLUSION_RE.lastIndex = 0;
    if (aHasTransclusion !== bHasTransclusion) {
      return aHasTransclusion ? 1 : -1;
    }
    return a.slug.localeCompare(b.slug);
  });

  const seenBlockHashes = new Set<string>();
  const lockEntriesMap = new Map<string, CorpusLockEntry>();

  const addLockEntry = (entry: CorpusLockEntry) => {
    const key = `${entry.kind}|${entry.ref}|${entry.anchor ?? ""}|${entry.commitSha}|${entry.blockSha256}`;
    if (!lockEntriesMap.has(key)) {
      lockEntriesMap.set(key, entry);
    }
  };

  const resolveBodyTransclusions = (
    bodyMd: string,
    visiting: Set<string>,
    depth: number,
  ): { rendered: string; transclusionCount: number; deduplicatedCount: number } => {
    if (depth > 8) {
      return { rendered: bodyMd, transclusionCount: 0, deduplicatedCount: 0 };
    }

    let transclusionCount = 0;
    let deduplicatedCount = 0;

    const rendered = bodyMd.replace(WIKI_TRANSCLUSION_RE, (raw, inner: string) => {
      const directive = parseWikiDirective(raw, inner);
      const canonicalRef = directive.anchor ? `${directive.ref}#${directive.anchor}` : directive.ref;
      const target = byLookupKey.get(directive.ref);

      if (!target) {
        return `[Missing transclusion target: ${canonicalRef}]`;
      }
      if (target.split === "rlvr-eval-heldout") {
        return `[Transclusion blocked (split_violation): ${canonicalRef}]`;
      }
      if (visiting.has(target.slug)) {
        return `[Transclusion cycle detected: ${canonicalRef}]`;
      }

      let rawSection = target.body_md;
      if (directive.anchor) {
        const extracted = extractAnchorSection(target.body_md, directive.anchor);
        if (extracted === null) {
          return `[Missing transclusion anchor: ${canonicalRef}]`;
        }
        rawSection = extracted;
      }

      const nextVisiting = new Set(visiting);
      nextVisiting.add(target.slug);
      const nested = resolveBodyTransclusions(rawSection, nextVisiting, depth + 1);
      const resolvedSection = nested.rendered.trim();
      const blockSha256 = sha256Hex(resolvedSection);

      transclusionCount += 1 + nested.transclusionCount;
      deduplicatedCount += nested.deduplicatedCount;

      addLockEntry({
        ref: directive.ref,
        kind: "wiki",
        anchor: directive.anchor,
        version: directive.pinnedVersion,
        commitSha: target.commit_sha,
        blockSha256,
        license: target.license,
        split: target.split,
      });

      if (deduplicate && seenBlockHashes.has(blockSha256)) {
        deduplicatedCount += 1;
        return `[Transcluded canonical reference: ${canonicalRef}]`;
      }

      if (deduplicate) {
        seenBlockHashes.add(blockSha256);
      }

      return resolvedSection;
    });

    return { rendered, transclusionCount, deduplicatedCount };
  };

  const compiledBySlug = new Map<string, CompiledCorpusRow>();

  for (const art of orderedArticles) {
    const visiting = new Set<string>([art.slug]);
    const { rendered, transclusionCount, deduplicatedCount } = resolveBodyTransclusions(art.body_md, visiting, 0);
    const trimmedBody = rendered.trim();

    // Register this canonical article's own content and section hashes so any later
    // transclusion pointing at this canonical home emits a canonical reference instead of duplicating it.
    if (deduplicate) {
      seenBlockHashes.add(sha256Hex(trimmedBody));
      seenBlockHashes.add(sha256Hex(art.body_md.trim()));
      for (const sectionBody of extractHeadingSections(trimmedBody).values()) {
        seenBlockHashes.add(sha256Hex(sectionBody.trim()));
      }
    }

    const blockSha256 = sha256Hex(trimmedBody);
    addLockEntry({
      ref: art.slug,
      kind: "wiki",
      anchor: null,
      version: null,
      commitSha: art.commit_sha,
      blockSha256,
      license: art.license,
      split: art.split,
    });

    const fullText = `# ${art.title}\n\n${trimmedBody}`;
    compiledBySlug.set(art.slug, {
      id: art.slug,
      kind: "wiki_article",
      slug: art.slug,
      title: art.title,
      domain: art.domain,
      tier: art.tier,
      split: art.split,
      license: art.license,
      commitSha: art.commit_sha,
      contentSha256: blockSha256,
      tokenCount: estimateTokens(fullText),
      text: fullText,
      citations: safeParseJson<string[]>(art.citations_json, []),
      transclusionCount,
      deduplicatedCount,
    });
  }

  // Emit rows in deterministic slug ASC order.
  const rows = [...selectedArticles]
    .sort((a, b) => a.slug.localeCompare(b.slug))
    .map((art) => compiledBySlug.get(art.slug)!)
    .filter(Boolean);

  const lockfile = [...lockEntriesMap.values()].sort((a, b) => {
    return (
      a.kind.localeCompare(b.kind) ||
      a.ref.localeCompare(b.ref) ||
      (a.anchor ?? "").localeCompare(b.anchor ?? "") ||
      a.commitSha.localeCompare(b.commitSha)
    );
  });

  return { rows, lockfile };
}

function buildThreadLicenseLookup(database: LibraryDatabase): Map<string, string> {
  const map = new Map<string, string>();
  const rows = database.db.prepare(`SELECT slug, license FROM wiki_articles`).all() as Array<{
    slug: string;
    license: string;
  }>;
  for (const r of rows) {
    map.set(r.slug, r.license);
  }
  return map;
}

function formatQuestionPrompt(thread: RawQaThreadRow): string {
  const codeBlock = thread.mre_code ? `\n\n\`\`\`${thread.dialect}\n${thread.mre_code}\n\`\`\`` : "";
  return `${thread.title}\n\n${thread.body_md}${codeBlock}`.trim();
}

function formatAnswerText(bodyMd: string, codePatch: string | null, dialect: string): string {
  const patchBlock = codePatch ? `\n\n\`\`\`${dialect}\n${codePatch}\n\`\`\`` : "";
  return `${bodyMd}${patchBlock}`.trim();
}

function pickGoldAnswer(
  answers: RawQaAnswerRow[],
  branches: RawQaBranchRow[],
  dialect: string,
): { text: string; answerId: string | null; gateCertificate: Record<string, unknown> | null } | null {
  const sortedAnswers = [...answers].sort((a, b) => {
    if (a.is_accepted !== b.is_accepted) return b.is_accepted - a.is_accepted;
    if (a.is_compiler_verified !== b.is_compiler_verified) return b.is_compiler_verified - a.is_compiler_verified;
    const aChosen = a.dpo_role === "chosen" ? 1 : 0;
    const bChosen = b.dpo_role === "chosen" ? 1 : 0;
    if (aChosen !== bChosen) return bChosen - aChosen;
    if (a.upvotes !== b.upvotes) return b.upvotes - a.upvotes;
    return a.created_at.localeCompare(b.created_at);
  });

  const nonRejected = sortedAnswers.filter((a) => a.dpo_role !== "rejected");
  const topAnswer = nonRejected[0];
  if (topAnswer) {
    return {
      text: formatAnswerText(topAnswer.body_md, topAnswer.code_patch, dialect),
      answerId: topAnswer.id,
      gateCertificate: safeParseJson<Record<string, unknown> | null>(topAnswer.gate_certificate_json, null),
    };
  }

  const verifiedBranch = branches.find((b) => b.outcome === "verified_solution");
  if (verifiedBranch) {
    return {
      text: formatAnswerText(verifiedBranch.answer_md, verifiedBranch.code_patch, dialect),
      answerId: verifiedBranch.id,
      gateCertificate: safeParseJson<Record<string, unknown> | null>(verifiedBranch.verification_gate_json, null),
    };
  }

  return null;
}

function buildSftCandidates(
  database: LibraryDatabase,
  spec: CorpusMixtureSpec,
): {
  canonicalRows: CompiledCorpusRow[];
  variantRows: CompiledCorpusRow[];
  lockfile: CorpusLockEntry[];
  excludedModelCount: number;
} {
  const allowedDomains = normalizeFilterSet(spec.domains);
  const allowedLicenses = normalizeFilterSet(spec.allowedLicenses);
  const excludedModels = normalizeFilterSet(spec.excludeSourceModels);
  const includeRawVariants = spec.includeRawVariants !== false;
  const wikiLicenses = buildThreadLicenseLookup(database);

  const threads = database.db
    .prepare(`SELECT * FROM qa_threads WHERE split != 'rlvr-eval-heldout' ORDER BY id ASC`)
    .all() as RawQaThreadRow[];

  const canonicalRows: CompiledCorpusRow[] = [];
  const variantRows: CompiledCorpusRow[] = [];
  const lockfile: CorpusLockEntry[] = [];
  let excludedModelCount = 0;

  const eligibleThreads = new Map<
    string,
    { thread: RawQaThreadRow; license: string; goldAnswerText: string; branchAnswers: Map<string, string> }
  >();

  for (const thread of threads) {
    const license = (thread.wiki_slug ? wikiLicenses.get(thread.wiki_slug) : undefined) ?? "CC-BY-SA-4.0";
    if (!matchesDomain(thread.domain, allowedDomains) || !matchesLicense(license, allowedLicenses)) {
      continue;
    }

    const sourceModels = safeParseJson<string[]>(thread.source_models_json, []);
    if (hasExcludedModel(sourceModels, excludedModels)) {
      excludedModelCount++;
      continue;
    }

    const answers = database.db
      .prepare(`SELECT * FROM qa_answers WHERE thread_id = ? ORDER BY is_accepted DESC, upvotes DESC, created_at ASC`)
      .all(thread.id) as RawQaAnswerRow[];

    const branches = database.db
      .prepare(`SELECT * FROM qa_branches WHERE thread_id = ? ORDER BY created_at ASC, id ASC`)
      .all(thread.id) as RawQaBranchRow[];

    const topLevelAnswers = answers.filter((a) => !a.branch_id);
    const gold = pickGoldAnswer(topLevelAnswers.length > 0 ? topLevelAnswers : answers, branches, thread.dialect);
    if (!gold) continue;

    const systemContent = `You are an expert ${thread.dialect} engineering assistant in domain '${thread.domain}'.`;
    const messages: ChatMlMessage[] = [
      { role: "system", content: systemContent },
      { role: "user", content: formatQuestionPrompt(thread) },
      { role: "assistant", content: gold.text },
    ];

    const branchAnswerMap = new Map<string, string>();
    for (const branch of branches) {
      if (branch.outcome === "pitfall_negative") continue;
      const branchAnswers = answers.filter((a) => a.branch_id === branch.id && a.dpo_role !== "rejected");
      const branchGold = pickGoldAnswer(branchAnswers, [branch], thread.dialect);
      const branchReply = branchGold?.text ?? formatAnswerText(branch.answer_md, branch.code_patch, thread.dialect);
      if (!branchReply) continue;
      branchAnswerMap.set(branch.id, branchReply);
      messages.push(
        { role: "user", content: `Follow-up (${branch.branch_title}): ${branch.question_delta_md}` },
        { role: "assistant", content: branchReply },
      );
    }

    const fullText = messages.map((m) => `${m.role}: ${m.content}`).join("\n\n");
    const contentHash = sha256Hex(fullText);

    canonicalRows.push({
      id: thread.id,
      kind: "sft_canonical",
      canonicalQaId: thread.id,
      wikiSlug: thread.wiki_slug,
      domain: thread.domain,
      dialect: thread.dialect,
      split: thread.split,
      license,
      sourceModels,
      messages,
      tokenCount: estimateTokens(fullText),
    });

    lockfile.push({
      ref: thread.id,
      kind: "sft",
      anchor: null,
      version: null,
      commitSha: thread.graduated_commit_sha ?? contentHash.slice(0, 12),
      blockSha256: contentHash,
      license,
      split: thread.split,
    });

    eligibleThreads.set(thread.id, {
      thread,
      license,
      goldAnswerText: gold.text,
      branchAnswers: branchAnswerMap,
    });
  }

  if (includeRawVariants) {
    const variants = database.db
      .prepare(
        `SELECT * FROM chat_cluster_variants
         WHERE allow_training_opt_in = 1 AND tenant_scope = 'public' AND canonical_qa_id IS NOT NULL
         ORDER BY id ASC`,
      )
      .all() as RawChatVariantRow[];

    for (const variant of variants) {
      if (variant.source_model && excludedModels?.has(variant.source_model.trim().toLowerCase())) {
        excludedModelCount++;
        continue;
      }

      const parent = eligibleThreads.get(variant.canonical_qa_id!);
      if (!parent) continue;

      const { thread, license, goldAnswerText, branchAnswers } = parent;
      const assistantText = (variant.branch_id && branchAnswers.get(variant.branch_id)) || goldAnswerText;
      const systemContent = `You are an expert ${thread.dialect} engineering assistant in domain '${thread.domain}'.`;
      const userContent = variant.error_context
        ? `${variant.redacted_prompt}\n\nError Context:\n${variant.error_context}`
        : variant.redacted_prompt;

      const messages: ChatMlMessage[] = [
        { role: "system", content: systemContent },
        { role: "user", content: userContent },
        { role: "assistant", content: assistantText },
      ];

      const fullText = messages.map((m) => `${m.role}: ${m.content}`).join("\n\n");
      variantRows.push({
        id: variant.trace_id || `variant_${variant.id}`,
        kind: "sft_variant",
        canonicalQaId: variant.canonical_qa_id,
        clusterId: variant.cluster_id,
        branchId: variant.branch_id,
        traceId: variant.trace_id,
        domain: thread.domain,
        dialect: thread.dialect,
        split: thread.split,
        license,
        sourceModel: variant.source_model,
        similarityScore: variant.similarity_score,
        messages,
        tokenCount: estimateTokens(fullText),
      });
    }
  }

  return { canonicalRows, variantRows, lockfile, excludedModelCount };
}

function extractCritiqueText(
  gateJson: string | null,
  fallback: string,
): { text: string; parsed: Record<string, unknown> | null } {
  const parsed = safeParseJson<Record<string, unknown> | null>(gateJson, null);
  if (!parsed) return { text: fallback, parsed: null };
  for (const key of ["critique", "reason", "error", "message", "summary"]) {
    const val = parsed[key];
    if (typeof val === "string" && val.trim()) {
      return { text: val.trim(), parsed };
    }
  }
  return { text: fallback, parsed };
}

function buildDpoCandidates(
  database: LibraryDatabase,
  spec: CorpusMixtureSpec,
): { dpoRows: CompiledCorpusRow[]; lockfile: CorpusLockEntry[]; excludedModelCount: number } {
  const allowedDomains = normalizeFilterSet(spec.domains);
  const allowedLicenses = normalizeFilterSet(spec.allowedLicenses);
  const excludedModels = normalizeFilterSet(spec.excludeSourceModels);
  const wikiLicenses = buildThreadLicenseLookup(database);

  const threads = database.db
    .prepare(`SELECT * FROM qa_threads WHERE split != 'rlvr-eval-heldout' ORDER BY id ASC`)
    .all() as RawQaThreadRow[];

  const dpoRows: CompiledCorpusRow[] = [];
  const lockfile: CorpusLockEntry[] = [];
  let excludedModelCount = 0;

  for (const thread of threads) {
    const license = (thread.wiki_slug ? wikiLicenses.get(thread.wiki_slug) : undefined) ?? "CC-BY-SA-4.0";
    if (!matchesDomain(thread.domain, allowedDomains) || !matchesLicense(license, allowedLicenses)) {
      continue;
    }

    const sourceModels = safeParseJson<string[]>(thread.source_models_json, []);
    if (hasExcludedModel(sourceModels, excludedModels)) {
      excludedModelCount++;
      continue;
    }

    const answers = database.db
      .prepare(`SELECT * FROM qa_answers WHERE thread_id = ? ORDER BY is_accepted DESC, upvotes DESC, created_at ASC`)
      .all(thread.id) as RawQaAnswerRow[];

    const branches = database.db
      .prepare(`SELECT * FROM qa_branches WHERE thread_id = ? ORDER BY created_at ASC, id ASC`)
      .all(thread.id) as RawQaBranchRow[];

    const chosenAnswers = answers.filter(
      (a) => a.dpo_role === "chosen" || a.is_accepted === 1 || a.is_compiler_verified === 1,
    );
    const rejectedAnswers = answers.filter((a) => a.dpo_role === "rejected");

    const basePrompt = formatQuestionPrompt(thread);

    // 1. Pair chosen vs rejected qa_answers
    if (chosenAnswers.length > 0 && rejectedAnswers.length > 0) {
      const primaryChosen = chosenAnswers[0]!;
      const chosenCert = safeParseJson<Record<string, unknown> | null>(primaryChosen.gate_certificate_json, null);
      const chosenText = formatAnswerText(primaryChosen.body_md, primaryChosen.code_patch, thread.dialect);

      for (const rejected of rejectedAnswers) {
        const rejectedText = formatAnswerText(rejected.body_md, rejected.code_patch, thread.dialect);
        const { text: critique, parsed: rejectedCert } = extractCritiqueText(
          rejected.gate_certificate_json,
          "Rejected answer failed compiler or peer verification gate.",
        );

        const rowId = `${thread.id}:dpo:${primaryChosen.id}:${rejected.id}`;
        const combinedText = `${basePrompt}\n\n${chosenText}\n\n${rejectedText}`;
        const rowHash = sha256Hex(combinedText);

        dpoRows.push({
          id: rowId,
          kind: "dpo_answer_pair",
          threadId: thread.id,
          domain: thread.domain,
          dialect: thread.dialect,
          split: thread.split,
          license,
          sourceModels,
          prompt: basePrompt,
          chosen: chosenText,
          rejected: rejectedText,
          critique,
          gate_diff: {
            chosenVerified: Boolean(primaryChosen.is_compiler_verified),
            rejectedVerified: Boolean(rejected.is_compiler_verified),
            chosenGate: chosenCert,
            rejectedGate: rejectedCert,
          },
          tokenCount: estimateTokens(combinedText),
        });

        lockfile.push({
          ref: rowId,
          kind: "sft",
          anchor: null,
          version: null,
          commitSha: thread.graduated_commit_sha ?? rowHash.slice(0, 12),
          blockSha256: rowHash,
          license,
          split: thread.split,
        });
      }
    }

    // 2. Pair verified solution vs pitfall_negative branches
    const goldFallback = pickGoldAnswer(answers, branches, thread.dialect);
    const pitfallBranches = branches.filter((b) => b.outcome === "pitfall_negative");
    if (goldFallback && pitfallBranches.length > 0) {
      for (const pitfall of pitfallBranches) {
        const branchPrompt = `${basePrompt}\n\nBranch (${pitfall.branch_title}): ${pitfall.question_delta_md}`.trim();
        const rejectedText = formatAnswerText(pitfall.answer_md, pitfall.code_patch, thread.dialect);
        const { text: critique, parsed: branchGate } = extractCritiqueText(
          pitfall.verification_gate_json,
          `Pitfall branch '${pitfall.branch_title}' failed verification gate.`,
        );

        const rowId = `${thread.id}:branch:${pitfall.id}`;
        const combinedText = `${branchPrompt}\n\n${goldFallback.text}\n\n${rejectedText}`;
        const rowHash = sha256Hex(combinedText);

        dpoRows.push({
          id: rowId,
          kind: "dpo_branch_pitfall",
          threadId: thread.id,
          branchId: pitfall.id,
          domain: thread.domain,
          dialect: thread.dialect,
          split: thread.split,
          license,
          sourceModels,
          prompt: branchPrompt,
          chosen: goldFallback.text,
          rejected: rejectedText,
          critique,
          gate_diff: {
            chosenVerified: true,
            rejectedVerified: false,
            chosenGate: goldFallback.gateCertificate,
            rejectedGate: branchGate,
          },
          tokenCount: estimateTokens(combinedText),
        });

        lockfile.push({
          ref: rowId,
          kind: "sft",
          anchor: pitfall.id,
          version: null,
          commitSha: thread.graduated_commit_sha ?? rowHash.slice(0, 12),
          blockSha256: rowHash,
          license,
          split: thread.split,
        });
      }
    }
  }

  return { dpoRows, lockfile, excludedModelCount };
}

function buildRlvrCandidates(
  database: LibraryDatabase,
  spec: CorpusMixtureSpec,
  phase: "rlvr-train" | "rlvr-eval",
): { rows: CompiledCorpusRow[]; lockfile: CorpusLockEntry[]; excludedModelCount: number } {
  const targetSplit: CorpusSplit = phase === "rlvr-eval" ? "rlvr-eval-heldout" : "rlvr-train";
  const allowedDomains = normalizeFilterSet(spec.domains);
  const allowedLicenses = normalizeFilterSet(spec.allowedLicenses);
  const excludedModels = normalizeFilterSet(spec.excludeSourceModels);
  const wikiLicenses = buildThreadLicenseLookup(database);

  const rows: CompiledCorpusRow[] = [];
  const lockfile: CorpusLockEntry[] = [];
  let excludedModelCount = 0;

  const articles = database.db
    .prepare(`SELECT * FROM wiki_articles WHERE split = ? ORDER BY slug ASC`)
    .all(targetSplit) as RawWikiArticleRow[];

  for (const art of articles) {
    if (
      !meetsMinTier(art.tier, spec.minTier) ||
      !matchesDomain(art.domain, allowedDomains) ||
      !matchesLicense(art.license, allowedLicenses)
    ) {
      continue;
    }

    const text = `# ${art.title}\n\n${art.body_md}`;
    const canarySha256 = sha256Hex(`canary:${phase}:${art.slug}:${art.content_sha256}`);
    rows.push({
      id: art.slug,
      kind: "rlvr_wiki_task",
      slug: art.slug,
      title: art.title,
      domain: art.domain,
      tier: art.tier,
      split: art.split,
      license: art.license,
      canarySha256,
      tokenCount: art.token_count > 0 ? art.token_count : estimateTokens(text),
      text,
    });
    lockfile.push({
      ref: art.slug,
      kind: "rlvr",
      anchor: null,
      version: null,
      commitSha: art.commit_sha,
      blockSha256: art.content_sha256,
      license: art.license,
      split: art.split,
    });
  }

  const threads = database.db
    .prepare(`SELECT * FROM qa_threads WHERE split = ? ORDER BY id ASC`)
    .all(targetSplit) as RawQaThreadRow[];

  for (const thread of threads) {
    const license = (thread.wiki_slug ? wikiLicenses.get(thread.wiki_slug) : undefined) ?? "CC-BY-SA-4.0";
    if (!matchesDomain(thread.domain, allowedDomains) || !matchesLicense(license, allowedLicenses)) {
      continue;
    }
    const sourceModels = safeParseJson<string[]>(thread.source_models_json, []);
    if (hasExcludedModel(sourceModels, excludedModels)) {
      excludedModelCount++;
      continue;
    }

    const answers = database.db
      .prepare(`SELECT * FROM qa_answers WHERE thread_id = ? ORDER BY is_accepted DESC, upvotes DESC`)
      .all(thread.id) as RawQaAnswerRow[];
    const branches = database.db
      .prepare(`SELECT * FROM qa_branches WHERE thread_id = ? ORDER BY created_at ASC`)
      .all(thread.id) as RawQaBranchRow[];
    const gold = pickGoldAnswer(answers, branches, thread.dialect);

    const prompt = formatQuestionPrompt(thread);
    const fullText = gold ? `${prompt}\n\n${gold.text}` : prompt;
    const contentSha = sha256Hex(fullText);
    const canarySha256 = sha256Hex(`canary:${phase}:${thread.id}:${contentSha}`);

    rows.push({
      id: thread.id,
      kind: "rlvr_qa_task",
      threadId: thread.id,
      domain: thread.domain,
      dialect: thread.dialect,
      split: thread.split,
      license,
      prompt,
      referenceSolution: gold?.text ?? null,
      canarySha256,
      tokenCount: estimateTokens(fullText),
      text: fullText,
    });

    lockfile.push({
      ref: thread.id,
      kind: "rlvr",
      anchor: null,
      version: null,
      commitSha: thread.graduated_commit_sha ?? contentSha.slice(0, 12),
      blockSha256: contentSha,
      license,
      split: thread.split,
    });
  }

  const certs = database.db
    .prepare(`SELECT * FROM rlvr_certificates ORDER BY timestamp_ms DESC, certificate_id ASC`)
    .all() as RawRlvrCertRow[];

  for (const cert of certs) {
    if (excludedModels?.has(cert.model_id.trim().toLowerCase())) {
      excludedModelCount++;
      continue;
    }

    const payload = safeParseJson<Record<string, unknown>>(cert.payload_json, {});
    const certSplit = typeof payload["split"] === "string" ? payload["split"] : null;
    if (certSplit && certSplit !== targetSplit) {
      continue;
    }
    const certDomain = typeof payload["domain"] === "string" ? payload["domain"] : "rlvr";
    const certLicense = typeof payload["license"] === "string" ? payload["license"] : "AGPL-3.0-or-later";
    if (!matchesDomain(certDomain, allowedDomains) || !matchesLicense(certLicense, allowedLicenses)) {
      continue;
    }

    const contentSha = sha256Hex(cert.payload_json);
    const canarySha256 = sha256Hex(`canary:${phase}:${cert.certificate_id}:${contentSha}`);
    const text = `RLVR Certificate ${cert.certificate_id} env=${cert.env_id} model=${cert.model_id} reward=${cert.reward}`;

    rows.push({
      id: cert.certificate_id,
      kind: "rlvr_certificate",
      certificateId: cert.certificate_id,
      envId: cert.env_id,
      modelId: cert.model_id,
      seed: cert.seed,
      reward: cert.reward,
      hardPass: cert.hard_pass === 1,
      domain: certDomain,
      split: targetSplit,
      license: certLicense,
      canarySha256,
      tokenCount: estimateTokens(cert.payload_json),
      text,
    });

    lockfile.push({
      ref: cert.certificate_id,
      kind: "rlvr",
      anchor: cert.env_id,
      version: null,
      commitSha: contentSha.slice(0, 12),
      blockSha256: contentSha,
      license: certLicense,
      split: targetSplit,
    });
  }

  return { rows, lockfile, excludedModelCount };
}

function summarizeRows(rows: CompiledCorpusRow[]): {
  licenseSummary: Record<string, number>;
  domains: string[];
  tokenCount: number;
} {
  const licenseSummary: Record<string, number> = {};
  const domainSet = new Set<string>();
  let tokenCount = 0;

  for (const row of rows) {
    licenseSummary[row.license] = (licenseSummary[row.license] ?? 0) + 1;
    domainSet.add(row.domain);
    tokenCount += row.tokenCount;
  }

  return {
    licenseSummary,
    domains: [...domainSet].sort((a, b) => a.localeCompare(b)),
    tokenCount,
  };
}

function compileInternal(database: LibraryDatabase, spec: CorpusMixtureSpec): InternalCompilationArtifacts {
  if (spec.phase === "pretrain") {
    const { rows: candidates, lockfile } = buildPretrainCandidates(database, spec);
    const { cleanRows, report } = runDecontaminationPass(database, "pretrain", candidates);
    const { licenseSummary, domains, tokenCount } = summarizeRows(cleanRows);
    return {
      rows: cleanRows,
      canonicalRows: cleanRows,
      variantRows: [],
      dpoRows: [],
      lockfile,
      excludedModelCount: 0,
      decontamReport: report,
      licenseSummary,
      domains,
      tokenCount,
    };
  }

  if (spec.phase === "sft") {
    const { canonicalRows, variantRows, lockfile, excludedModelCount } = buildSftCandidates(database, spec);
    const allCandidates = [...canonicalRows, ...variantRows];
    const { cleanRows, report } = runDecontaminationPass(database, "sft", allCandidates);
    const quarantinedSet = new Set(report.quarantinedIds);
    const cleanCanonical = canonicalRows.filter((r) => !quarantinedSet.has(r.id));
    const cleanVariants = variantRows.filter((r) => !quarantinedSet.has(r.id));
    const { licenseSummary, domains, tokenCount } = summarizeRows(cleanRows);
    return {
      rows: cleanRows,
      canonicalRows: cleanCanonical,
      variantRows: cleanVariants,
      dpoRows: [],
      lockfile,
      excludedModelCount,
      decontamReport: report,
      licenseSummary,
      domains,
      tokenCount,
    };
  }

  if (spec.phase === "dpo") {
    const { dpoRows, lockfile, excludedModelCount } = buildDpoCandidates(database, spec);
    const { cleanRows, report } = runDecontaminationPass(database, "dpo", dpoRows);
    const { licenseSummary, domains, tokenCount } = summarizeRows(cleanRows);
    return {
      rows: cleanRows,
      canonicalRows: [],
      variantRows: [],
      dpoRows: cleanRows,
      lockfile,
      excludedModelCount,
      decontamReport: report,
      licenseSummary,
      domains,
      tokenCount,
    };
  }

  const rlvrPhase = spec.phase === "rlvr-eval" ? "rlvr-eval" : "rlvr-train";
  const { rows: candidates, lockfile, excludedModelCount } = buildRlvrCandidates(database, spec, rlvrPhase);
  const { cleanRows, report } = runDecontaminationPass(database, rlvrPhase, candidates);
  const { licenseSummary, domains, tokenCount } = summarizeRows(cleanRows);
  return {
    rows: cleanRows,
    canonicalRows: cleanRows,
    variantRows: [],
    dpoRows: [],
    lockfile,
    excludedModelCount,
    decontamReport: report,
    licenseSummary,
    domains,
    tokenCount,
  };
}

function toJsonl(rows: CompiledCorpusRow[]): string {
  if (rows.length === 0) return "";
  return rows.map((row) => JSON.stringify(row)).join("\n") + "\n";
}

function mapReleaseRow(row: RawCorpusReleaseRow): CorpusReleaseRecord {
  return {
    id: row.id,
    packageName: row.package_name,
    version: row.version,
    phase: row.phase,
    lockfile: safeParseJson<CorpusLockEntry[]>(row.lockfile_json, []),
    licenseSummary: safeParseJson<Record<string, number>>(row.license_summary_json, {}),
    artifactManifest: safeParseJson<Record<string, unknown>>(row.artifact_manifest_json, {}),
    decontamReport: safeParseJson<CorpusDecontaminationReport>(row.decontam_report_json, {
      checkedEvalCount: 0,
      candidateCount: 0,
      quarantinedCount: 0,
      quarantinedIds: [],
      contaminationRate: 0,
      ngramSize: DECONTAM_PRIMARY_NGRAM,
    }),
    rowCount: row.row_count,
    tokenCount: row.token_count,
    createdAt: row.created_at,
  };
}

function extractPrimaryText(row: Record<string, unknown>): string {
  for (const key of ["text", "markdown", "bodyMd", "body_md", "prompt"]) {
    const val = row[key];
    if (typeof val === "string" && val.length > 0) {
      return val;
    }
  }
  if (Array.isArray(row["messages"])) {
    const parts: string[] = [];
    for (const msg of row["messages"] as Array<{ role?: unknown; content?: unknown }>) {
      if (typeof msg?.content === "string" && msg.content.length > 0) {
        const role = typeof msg.role === "string" ? msg.role : "message";
        parts.push(`${role}: ${msg.content}`);
      }
    }
    if (parts.length > 0) return parts.join("\n\n");
  }
  if (typeof row["title"] === "string" && row["title"].length > 0) {
    return row["title"];
  }
  return "";
}

function createUstarHeader(entryName: string, size: number, mtimeSeconds = 0): Buffer {
  const header = Buffer.alloc(512, 0);
  const nameBuf = Buffer.from(entryName, "utf8");
  if (nameBuf.length <= 100) {
    nameBuf.copy(header, 0, 0, nameBuf.length);
  } else {
    const slashIdx = entryName.lastIndexOf("/", 155);
    if (slashIdx > 0 && entryName.length - slashIdx - 1 <= 100) {
      Buffer.from(entryName.slice(0, slashIdx), "utf8").copy(header, 345, 0, 155);
      Buffer.from(entryName.slice(slashIdx + 1), "utf8").copy(header, 0, 0, 100);
    } else {
      nameBuf.copy(header, 0, 0, 100);
    }
  }

  header.write("0000644\0", 100, 8, "ascii");
  header.write("0000000\0", 108, 8, "ascii");
  header.write("0000000\0", 116, 8, "ascii");
  header.write(`${size.toString(8).padStart(11, "0")}\0`, 124, 12, "ascii");
  header.write(`${Math.max(0, Math.floor(mtimeSeconds)).toString(8).padStart(11, "0")}\0`, 136, 12, "ascii");
  header.fill(0x20, 148, 156);
  header[156] = 0x30;
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write("modelscript\0", 265, 12, "ascii");
  header.write("modelscript\0", 297, 12, "ascii");
  header.write("0000000\0", 329, 8, "ascii");
  header.write("0000000\0", 337, 8, "ascii");

  let checksum = 0;
  for (let i = 0; i < 512; i++) {
    checksum += header[i]!;
  }
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

/**
 * Zero-dependency POSIX USTAR `.tar` builder for WebDataset shards.
 * Emits `<idx>.json` (full row JSON) and `<idx>.txt` (primary text/prompt/markdown)
 * padded to 512-byte boundaries plus two 512-byte zero EOF blocks.
 */
export function buildWebDatasetTar(rows: Record<string, unknown>[]): Buffer {
  const chunks: Buffer[] = [];

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    const idx = String(i).padStart(6, "0");
    const jsonBuf = Buffer.from(JSON.stringify(row, null, 2), "utf8");
    const txtBuf = Buffer.from(extractPrimaryText(row), "utf8");

    const entries: Array<{ name: string; data: Buffer }> = [
      { name: `${idx}.json`, data: jsonBuf },
      { name: `${idx}.txt`, data: txtBuf },
    ];

    for (const entry of entries) {
      chunks.push(createUstarHeader(entry.name, entry.data.length, 0));
      if (entry.data.length > 0) {
        chunks.push(entry.data);
        const rem = entry.data.length % 512;
        if (rem !== 0) {
          chunks.push(Buffer.alloc(512 - rem, 0));
        }
      }
    }
  }

  chunks.push(Buffer.alloc(1024, 0));
  return Buffer.concat(chunks);
}

function inferColumnarType(values: unknown[]): ColumnarSchemaField["type"] {
  const nonNull = values.filter((v) => v !== null && v !== undefined);
  if (nonNull.length === 0) return "null";

  let allString = true;
  let allBoolean = true;
  let allNumber = true;
  let allInt = true;

  for (const val of nonNull) {
    if (typeof val !== "string") allString = false;
    if (typeof val !== "boolean") allBoolean = false;
    if (typeof val !== "number" || !Number.isFinite(val)) {
      allNumber = false;
      allInt = false;
    } else if (!Number.isInteger(val)) {
      allInt = false;
    }
  }

  if (allString) return "string";
  if (allBoolean) return "boolean";
  if (allNumber) return allInt ? "int64" : "float64";
  return "json";
}

/**
 * Converts row-oriented corpus records into an Apache-Arrow-compatible columnar JSON payload.
 */
export function buildColumnarPayload(rows: Record<string, unknown>[]): ColumnarPayload {
  const columnNames: string[] = [];
  const seen = new Set<string>();

  for (const row of rows) {
    for (const key of Object.keys(row)) {
      if (!seen.has(key)) {
        seen.add(key);
        columnNames.push(key);
      }
    }
  }

  const columns: Record<string, unknown[]> = {};
  const schema: ColumnarSchemaField[] = [];

  for (const name of columnNames) {
    const colValues = rows.map((r) => (r[name] === undefined ? null : r[name]));
    columns[name] = colValues;
    schema.push({ name, type: inferColumnarType(colValues) });
  }

  return {
    format: "modelscript.columnar.v1",
    rowCount: rows.length,
    schema,
    columns,
  };
}

/**
 * Performs a dry-run preview of a corpus mixture specification without writing a release row.
 */
export function previewCorpusMixture(database: LibraryDatabase, spec: CorpusMixtureSpec): CorpusMixturePreview {
  const compiled = compileInternal(database, spec);
  return {
    rowCount: compiled.rows.length,
    tokenCount: compiled.tokenCount,
    variantCount: compiled.variantRows.length,
    licenseSummary: compiled.licenseSummary,
    domains: compiled.domains,
    excludedModelCount: compiled.excludedModelCount,
    decontamReport: compiled.decontamReport,
    sampleRows: compiled.rows.slice(0, 5),
  };
}

/**
 * Compiles a corpus mixture specification, runs cross-phase decontamination,
 * persists the release metadata into `corpus_releases`, and returns JSONL exports.
 */
export function compileCorpusRelease(database: LibraryDatabase, spec: CorpusMixtureSpec): CompileCorpusReleaseResult {
  const packageName = spec.packageName?.trim() || `@modelscript/corpus-${spec.phase}`;
  const version = spec.version?.trim() || "0.1.0";
  const compiled = compileInternal(database, { ...spec, packageName, version });

  const canonicalJsonl = toJsonl(compiled.canonicalRows);
  const variantsJsonl = toJsonl(compiled.variantRows);
  const dpoJsonl = toJsonl(compiled.dpoRows);

  const existingRow = database.db
    .prepare(`SELECT id FROM corpus_releases WHERE package_name = ? AND version = ?`)
    .get(packageName, version) as { id: string } | undefined;
  const id = existingRow?.id ?? `rel_${crypto.randomBytes(12).toString("hex")}`;

  let provenanceCid: string | null = null;
  try {
    const provNode = recordProvenanceNode(database, {
      nodeKind: "dataset-shard",
      refId: id,
      governance: {
        allowRag: true,
        allowPretrain: spec.phase === "pretrain",
        allowPosttrain: spec.phase === "sft" || spec.phase === "dpo" || spec.phase === "rlvr-train",
      },
    });
    provenanceCid = provNode.cid;
  } catch {
    // Provenance recording is best-effort and must not fail compilation
  }

  const artifactManifest: Record<string, unknown> = {
    packageName,
    version,
    phase: spec.phase,
    provenanceCid,
    spec: {
      packageName,
      version,
      phase: spec.phase,
      domains: spec.domains,
      allowedLicenses: spec.allowedLicenses,
      minTier: spec.minTier,
      excludeSourceModels: spec.excludeSourceModels,
      includeRawVariants: spec.includeRawVariants,
      deduplicateTransclusions: spec.deduplicateTransclusions,
    },
    domains: compiled.domains,
    excludedModelCount: compiled.excludedModelCount,
    canonicalCount: compiled.canonicalRows.length,
    variantCount: compiled.variantRows.length,
    dpoCount: compiled.dpoRows.length,
    canonicalSha256: sha256Hex(canonicalJsonl),
    variantsSha256: sha256Hex(variantsJsonl),
    dpoSha256: sha256Hex(dpoJsonl),
    lockfileSha256: sha256Hex(JSON.stringify(compiled.lockfile)),
  };

  database.db
    .prepare(
      `INSERT INTO corpus_releases (
        id, package_name, version, phase, lockfile_json, license_summary_json,
        artifact_manifest_json, decontam_report_json, row_count, token_count, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT(package_name, version) DO UPDATE SET
        phase = excluded.phase,
        lockfile_json = excluded.lockfile_json,
        license_summary_json = excluded.license_summary_json,
        artifact_manifest_json = excluded.artifact_manifest_json,
        decontam_report_json = excluded.decontam_report_json,
        row_count = excluded.row_count,
        token_count = excluded.token_count,
        created_at = datetime('now')`,
    )
    .run(
      id,
      packageName,
      version,
      spec.phase,
      JSON.stringify(compiled.lockfile),
      JSON.stringify(compiled.licenseSummary),
      JSON.stringify(artifactManifest),
      JSON.stringify(compiled.decontamReport),
      compiled.rows.length,
      compiled.tokenCount,
    );

  const persisted = database.db
    .prepare(`SELECT * FROM corpus_releases WHERE package_name = ? AND version = ?`)
    .get(packageName, version) as RawCorpusReleaseRow;

  return {
    release: mapReleaseRow(persisted),
    rows: compiled.rows,
    canonicalJsonl,
    variantsJsonl,
    dpoJsonl,
  };
}

/**
 * Lists persisted corpus releases, optionally filtered by phase.
 */
export function listCorpusReleases(
  database: LibraryDatabase,
  opts?: { phase?: CorpusPhase | undefined; limit?: number | undefined },
): CorpusReleaseRecord[] {
  const limit = Math.max(1, Math.min(200, opts?.limit ?? 50));
  const rows = opts?.phase
    ? (database.db
        .prepare(`SELECT * FROM corpus_releases WHERE phase = ? ORDER BY created_at DESC, id DESC LIMIT ?`)
        .all(opts.phase, limit) as RawCorpusReleaseRow[])
    : (database.db
        .prepare(`SELECT * FROM corpus_releases ORDER BY created_at DESC, id DESC LIMIT ?`)
        .all(limit) as RawCorpusReleaseRow[]);
  return rows.map(mapReleaseRow);
}

/**
 * Re-hydrates or returns the stored manifest, lockfile, JSONL, WebDataset TAR,
 * or columnar JSON payload for a corpus release.
 */
export function exportCorpusRelease(
  database: LibraryDatabase,
  releaseIdOrPkg: string,
  opts?: { format?: CorpusExportFormat | undefined; split?: "canonical" | "variants" | "dpo" | undefined },
): ExportCorpusReleaseResult | null {
  const key = releaseIdOrPkg.trim();
  if (!key) return null;

  let row = database.db.prepare(`SELECT * FROM corpus_releases WHERE id = ?`).get(key) as
    RawCorpusReleaseRow | undefined;

  if (!row) {
    const atIdx = key.lastIndexOf("@");
    if (atIdx > 0) {
      const pkg = key.slice(0, atIdx);
      const ver = key.slice(atIdx + 1);
      row = database.db
        .prepare(`SELECT * FROM corpus_releases WHERE package_name = ? AND version = ?`)
        .get(pkg, ver) as RawCorpusReleaseRow | undefined;
    }
  }

  if (!row) {
    row = database.db
      .prepare(`SELECT * FROM corpus_releases WHERE package_name = ? ORDER BY created_at DESC, id DESC LIMIT 1`)
      .get(key) as RawCorpusReleaseRow | undefined;
  }

  if (!row) return null;

  const release = mapReleaseRow(row);
  const format: CorpusExportFormat = opts?.format ?? "jsonl";
  const safeBase = `${release.packageName.replace(/^@/, "").replace(/[^a-zA-Z0-9._-]+/g, "-")}-${release.version}`;

  if (format === "lockfile") {
    const body = JSON.stringify(release.lockfile, null, 2);
    return {
      release,
      format: "lockfile",
      contentType: "application/json",
      filename: `${safeBase}.corpus.lock.json`,
      data: release.lockfile,
      body,
      sha256: sha256Hex(body),
    };
  }

  if (format === "manifest") {
    const body = JSON.stringify(release.artifactManifest, null, 2);
    return {
      release,
      format: "manifest",
      contentType: "application/json",
      filename: `${safeBase}.manifest.json`,
      data: release.artifactManifest,
      body,
      sha256: sha256Hex(body),
    };
  }

  const storedSpec = (release.artifactManifest["spec"] as CorpusMixtureSpec | undefined) ?? {
    packageName: release.packageName,
    version: release.version,
    phase: release.phase,
  };
  const compiled = compileInternal(database, {
    ...storedSpec,
    phase: release.phase,
    packageName: release.packageName,
    version: release.version,
  });

  const effectiveSplit: "canonical" | "variants" | "dpo" =
    opts?.split ?? (release.phase === "dpo" ? "dpo" : "canonical");

  const selectedRows =
    effectiveSplit === "variants"
      ? compiled.variantRows
      : effectiveSplit === "dpo"
        ? compiled.dpoRows
        : compiled.canonicalRows;

  if (format === "webdataset") {
    const tarBuf = buildWebDatasetTar(selectedRows);
    return {
      release,
      format: "webdataset",
      split: effectiveSplit,
      contentType: "application/x-tar",
      filename: `${safeBase}-${effectiveSplit}.tar`,
      data: tarBuf,
      body: tarBuf,
      sha256: sha256Hex(tarBuf),
    };
  }

  if (format === "columnar") {
    const payload = buildColumnarPayload(selectedRows);
    const body = JSON.stringify(payload, null, 2);
    return {
      release,
      format: "columnar",
      split: effectiveSplit,
      contentType: "application/json",
      filename: `${safeBase}-${effectiveSplit}.columnar.json`,
      data: payload,
      body,
      sha256: sha256Hex(body),
    };
  }

  const body = toJsonl(selectedRows);
  return {
    release,
    format: "jsonl",
    split: effectiveSplit,
    contentType: "application/x-ndjson",
    filename: `${safeBase}-${effectiveSplit}.jsonl`,
    data: body,
    body,
    sha256: sha256Hex(body),
  };
}
