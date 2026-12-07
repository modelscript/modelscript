// SPDX-License-Identifier: AGPL-3.0-or-later

import type { LibraryDatabase } from "../database.js";
import { evaluateFormalGatesForCandidate } from "../routes/rlhf-arena.js";
import type { CorpusSplit, WikiFirewallCheckResult, WikiQualityFirewallReport } from "./encyclopedia-types.js";
import {
  computeDensityScore,
  estimateTokenCount,
  parseYamlFrontmatter,
  resolveMarkdownTransclusions,
} from "./wiki-transclusion.js";

const DECONTAM_NGRAM_SIZE = 13;
const MIN_TOKEN_COUNT = 12;
const MIN_DENSITY_SCORE = 0.25;
const MAX_FORMAL_GATE_BLOCK_CHARS = 512 * 1024;
const FORMAL_GATE_LANGS = new Set(["modelica", "mo", "spice", "sysml2", "scad"]);

export interface RunWikiQualityFirewallInput {
  slug: string;
  split: CorpusSplit;
  bodyMd: string;
  citations?: string[] | undefined;
}

export interface ResolvedScholarlyCitation {
  raw: string;
  found: boolean;
  doi: string | null;
  title: string | null;
  year: number | null;
}

export interface WikiFormalGatesCheckResult extends WikiFirewallCheckResult {
  gate1GlrSyntax: boolean;
  gate2QudvUnits: boolean;
  gate3SmtFeasibility: boolean;
  gate4DaeBalance: boolean;
  blocksEvaluated: number;
  diagnostics: string[];
}

export interface WikiQualityFirewallExtendedReport extends WikiQualityFirewallReport {
  resolvedCitations: ResolvedScholarlyCitation[];
}

export interface RlvrTaskValidationResult {
  valid: boolean;
  errors: string[];
}

function tokenizeForNgrams(text: string): string[] {
  return text.toLowerCase().match(/[a-z0-9_]+/g) ?? [];
}

function build13Grams(text: string): Set<string> {
  const tokens = tokenizeForNgrams(text);
  const grams = new Set<string>();
  if (tokens.length < DECONTAM_NGRAM_SIZE) {
    return grams;
  }
  for (let i = 0; i <= tokens.length - DECONTAM_NGRAM_SIZE; i++) {
    grams.add(tokens.slice(i, i + DECONTAM_NGRAM_SIZE).join(" "));
  }
  return grams;
}

function has13GramOverlap(candidateGrams: Set<string>, heldoutText: string): boolean {
  if (candidateGrams.size === 0 || !heldoutText) return false;
  const tokens = tokenizeForNgrams(heldoutText);
  if (tokens.length < DECONTAM_NGRAM_SIZE) return false;
  for (let i = 0; i <= tokens.length - DECONTAM_NGRAM_SIZE; i++) {
    const gram = tokens.slice(i, i + DECONTAM_NGRAM_SIZE).join(" ");
    if (candidateGrams.has(gram)) {
      return true;
    }
  }
  return false;
}

interface ParsedFencedCodeBlock {
  lang: string;
  code: string;
}

function parseFencedCodeBlocks(md: string): { blocks: ParsedFencedCodeBlock[]; unclosed: boolean } {
  const lines = md.split(/\r?\n/);
  const blocks: ParsedFencedCodeBlock[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let fenceLang = "";
  let currentBlockLines: string[] = [];

  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx] ?? "";
    const fenceMatch = line.match(/^\s*(`{3,}|~{3,})(.*)$/);
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "";
      const ch = marker[0] ?? "`";
      const trailing = (fenceMatch[2] ?? "").trim();

      if (!inFence) {
        inFence = true;
        fenceChar = ch;
        fenceLen = marker.length;
        fenceLang = trailing.split(/\s+/)[0]?.toLowerCase() ?? "";
        currentBlockLines = [];
      } else if (ch === fenceChar && marker.length >= fenceLen && trailing === "") {
        blocks.push({ lang: fenceLang, code: currentBlockLines.join("\n") });
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
        fenceLang = "";
        currentBlockLines = [];
      } else if (inFence) {
        currentBlockLines.push(line);
      }
      continue;
    }

    if (inFence) {
      currentBlockLines.push(line);
    }
  }

  return { blocks, unclosed: inFence };
}

function checkFencedCodeBlocks(parsed: { blocks: ParsedFencedCodeBlock[]; unclosed: boolean }): {
  ok: boolean;
  reason?: string;
} {
  for (const block of parsed.blocks) {
    const syntaxIssue = checkCodeBlockSyntax(block.lang, block.code);
    if (syntaxIssue) {
      return { ok: false, reason: `Syntax imbalance in \`${block.lang || "code"}\` block: ${syntaxIssue}` };
    }
  }

  if (parsed.unclosed) {
    return { ok: false, reason: "Unclosed fenced code block detected" };
  }

  return { ok: true };
}

function checkCodeBlockSyntax(lang: string, code: string): string | null {
  if (!code.trim()) return null;

  // Check balanced (), {}, [] outside simple string literals and comments
  const stack: string[] = [];
  const pairs: Record<string, string> = { ")": "(", "}": "{", "]": "[" };
  let inDoubleQuote = false;
  let inSingleQuote = false;
  let escaped = false;

  const lines = code.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("//") || (lang === "python" && trimmed.startsWith("#"))) {
      continue;
    }
    inDoubleQuote = false;
    inSingleQuote = false;
    escaped = false;

    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && (inDoubleQuote || inSingleQuote)) {
        escaped = true;
        continue;
      }
      if (!inSingleQuote && ch === '"') {
        inDoubleQuote = !inDoubleQuote;
        continue;
      }
      if (!inDoubleQuote && ch === "'" && lang !== "modelica" && lang !== "mo") {
        inSingleQuote = !inSingleQuote;
        continue;
      }
      if (inDoubleQuote || inSingleQuote) continue;

      if (!inDoubleQuote && ch === "/" && line[i + 1] === "/") {
        break;
      }

      if (ch === "(" || ch === "{" || ch === "[") {
        stack.push(ch);
      } else if (ch === ")" || ch === "}" || ch === "]") {
        const expected = pairs[ch];
        const top = stack.pop();
        if (top !== expected) {
          return `unmatched '${ch}'`;
        }
      }
    }
  }

  if (stack.length > 0) {
    return `unclosed '${stack[stack.length - 1]}'`;
  }

  if (lang === "modelica" || lang === "mo") {
    const declMatches = [
      ...code.matchAll(
        /^\s*(?:partial\s+)?(model|package|function|connector|record|block)\s+([A-Za-z_][A-Za-z0-9_]*)\b/gm,
      ),
    ];
    for (const m of declMatches) {
      const name = m[2];
      if (name) {
        const endRe = new RegExp(`\\bend\\s+${name}\\s*;`);
        if (!endRe.test(code)) {
          return `Modelica ${m[1]} '${name}' missing matching 'end ${name};'`;
        }
      }
    }
  }

  if (lang === "json") {
    try {
      JSON.parse(code);
    } catch {
      return "invalid JSON syntax";
    }
  }

  return null;
}

function isValidCitationRef(ref: string): boolean {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.length < 3 || /\s/.test(trimmed)) {
    return false;
  }
  return /^(?:doi:|https?:\/\/|arxiv:|urn:|rfc:|std:|qa:|pkg:|msx:|10\.\d{4,9}\/|[a-zA-Z0-9][a-zA-Z0-9._:/#?=&~-]+)$/i.test(
    trimmed,
  );
}

function checkCitations(
  bodyMd: string,
  frontmatterCitations: string[],
  inputCitations: string[],
): { ok: boolean; reason?: string } {
  const inlineMatches = [...bodyMd.matchAll(/!?\[\[cite:([^\]]*)\]\]/g)];
  const inlineRefs = inlineMatches.map((m) => (m[1] ?? "").trim());

  const allProvided = [...inputCitations, ...frontmatterCitations];
  for (const ref of allProvided) {
    if (!isValidCitationRef(ref)) {
      return { ok: false, reason: `Malformed citation reference '${ref}'` };
    }
  }
  for (const ref of inlineRefs) {
    if (!isValidCitationRef(ref)) {
      return { ok: false, reason: `Malformed inline citation '[[cite:${ref}]]'` };
    }
  }

  const totalValid = allProvided.length + inlineRefs.length;
  if (totalValid === 0) {
    return {
      ok: false,
      reason: "Missing citations: provide non-empty citations or well-formed inline [[cite:...]] references",
    };
  }

  return { ok: true };
}

function parseCitationCandidate(raw: string): {
  urn: string;
  doi: string;
  arxivId: string;
  openalexId: string;
  citationKey: string;
} {
  const clean = raw.trim().replace(/^\/?sources\//i, "");

  let doi = "";
  if (/^https?:\/\/(?:dx\.)?doi\.org\//i.test(clean)) {
    doi = clean.replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, "").trim();
  } else if (/^urn:doi:/i.test(clean)) {
    doi = clean.slice("urn:doi:".length).trim();
  } else if (/^doi:/i.test(clean)) {
    doi = clean.slice("doi:".length).trim();
  } else if (/^10\.\d{4,9}\/\S+$/i.test(clean)) {
    doi = clean;
  }

  let arxivId = "";
  if (/^urn:arxiv:/i.test(clean)) {
    arxivId = clean.slice("urn:arxiv:".length).trim();
  } else if (/^arxiv:/i.test(clean)) {
    arxivId = clean.slice("arxiv:".length).trim();
  }

  let openalexId = "";
  if (/^urn:openalex:/i.test(clean)) {
    openalexId = clean.slice("urn:openalex:".length).trim();
  } else if (/^openalex:/i.test(clean)) {
    openalexId = clean.slice("openalex:".length).trim();
  }

  const citationKey = /^urn:cite:/i.test(clean)
    ? clean.slice("urn:cite:".length).trim()
    : /^cite:/i.test(clean)
      ? clean.slice("cite:".length).trim()
      : clean;

  const urn = doi
    ? `urn:doi:${doi.toLowerCase()}`
    : arxivId
      ? `urn:arxiv:${arxivId}`
      : openalexId
        ? `urn:openalex:${openalexId.toUpperCase()}`
        : clean;

  return { urn, doi, arxivId, openalexId, citationKey };
}

type SqliteConn = LibraryDatabase["db"];

function queryScholarlyWorksRow(
  conn: SqliteConn | null | undefined,
  rawTrimmed: string,
  parsed: ReturnType<typeof parseCitationCandidate>,
): { doi?: unknown; title?: unknown; publication_year?: unknown } | undefined {
  if (!conn) return undefined;
  try {
    return conn
      .prepare(
        `SELECT doi, title, publication_year
         FROM scholarly_works
         WHERE urn = ? COLLATE NOCASE
            OR urn = ? COLLATE NOCASE
            OR (? != '' AND doi IS NOT NULL AND LOWER(doi) = LOWER(?))
            OR (? != '' AND arxiv_id IS NOT NULL AND LOWER(arxiv_id) = LOWER(?))
            OR (? != '' AND openalex_id IS NOT NULL AND UPPER(openalex_id) = UPPER(?))
            OR (? != '' AND LOWER(citation_key) = LOWER(?))
         LIMIT 1`,
      )
      .get(
        rawTrimmed,
        parsed.urn,
        parsed.doi,
        parsed.doi,
        parsed.arxivId,
        parsed.arxivId,
        parsed.openalexId,
        parsed.openalexId,
        parsed.citationKey,
        parsed.citationKey,
      ) as { doi?: unknown; title?: unknown; publication_year?: unknown } | undefined;
  } catch {
    return undefined;
  }
}

function queryReferenceWorksFallback(
  conn: SqliteConn | null | undefined,
  rawTrimmed: string,
  parsed: ReturnType<typeof parseCitationCandidate>,
): { doi?: unknown; title?: unknown; publication_year?: unknown } | undefined {
  if (!conn) return undefined;
  try {
    return conn
      .prepare(
        `SELECT doi, title, year AS publication_year
         FROM reference_works
         WHERE (? != '' AND doi IS NOT NULL AND LOWER(doi) = LOWER(?))
            OR urn = ? COLLATE NOCASE
         LIMIT 1`,
      )
      .get(parsed.doi, parsed.doi, rawTrimmed) as
      { doi?: unknown; title?: unknown; publication_year?: unknown } | undefined;
  } catch {
    return undefined;
  }
}

/**
 * Resolves citation references against local `scholarly_works` (and optional `reference_works`)
 * tables without throwing if a database or table is absent.
 */
export function resolveScholarlyCitations(database: LibraryDatabase, citations: string[]): ResolvedScholarlyCitation[] {
  if (!Array.isArray(citations) || citations.length === 0) {
    return [];
  }

  let openalexConn: SqliteConn | null = null;
  let primaryConn: SqliteConn | null = null;
  try {
    openalexConn = (database as unknown as { openalexDb?: SqliteConn }).openalexDb ?? null;
  } catch {
    openalexConn = null;
  }
  try {
    primaryConn = database?.db ?? null;
  } catch {
    primaryConn = null;
  }

  return citations.map((raw) => {
    const rawStr = typeof raw === "string" ? raw : String(raw ?? "");
    const trimmed = rawStr.trim();
    if (!trimmed) {
      return { raw: rawStr, found: false, doi: null, title: null, year: null };
    }

    const parsed = parseCitationCandidate(trimmed);
    const row =
      queryScholarlyWorksRow(openalexConn, trimmed, parsed) ??
      queryScholarlyWorksRow(primaryConn, trimmed, parsed) ??
      queryReferenceWorksFallback(primaryConn, trimmed, parsed);

    if (!row) {
      return { raw: rawStr, found: false, doi: null, title: null, year: null };
    }

    const yearNum =
      row.publication_year !== null &&
      row.publication_year !== undefined &&
      Number.isFinite(Number(row.publication_year))
        ? Number(row.publication_year)
        : null;

    return {
      raw: rawStr,
      found: true,
      doi: typeof row.doi === "string" && row.doi.trim() ? row.doi.trim() : null,
      title: typeof row.title === "string" && row.title.trim() ? row.title.trim() : null,
      year: yearNum,
    };
  });
}

/**
 * Validates an `@modelscript/rlvr-core`-compatible task specification structure.
 */
export function validateRlvrTaskSpec(spec: Record<string, unknown>): RlvrTaskValidationResult {
  const errors: string[] = [];

  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    return { valid: false, errors: ["Task specification must be a non-null object"] };
  }

  const hasEnvId = typeof spec["envId"] === "string" && spec["envId"].trim().length > 0;
  const hasId = typeof spec["id"] === "string" && spec["id"].trim().length > 0;
  if (!hasEnvId && !hasId) {
    errors.push("Missing required non-empty 'envId' or 'id'");
  }

  if (typeof spec["dialect"] !== "string" || spec["dialect"].trim().length === 0) {
    errors.push("Missing required non-empty 'dialect'");
  }

  const publicFiles = spec["publicFiles"];
  if (!Array.isArray(publicFiles) || publicFiles.length === 0) {
    errors.push("'publicFiles' must be a non-empty array");
  } else {
    publicFiles.forEach((file, idx) => {
      if (!file || typeof file !== "object" || Array.isArray(file)) {
        errors.push(`publicFiles[${idx}] must be an object`);
        return;
      }
      const entry = file as Record<string, unknown>;
      if (typeof entry["path"] !== "string" || entry["path"].trim().length === 0) {
        errors.push(`publicFiles[${idx}].path must be a non-empty string`);
      }
      if (typeof entry["content"] !== "string") {
        errors.push(`publicFiles[${idx}].content must be a string`);
      }
    });
  }

  const rubric = spec["rubric"];
  if (!rubric || typeof rubric !== "object" || Array.isArray(rubric)) {
    errors.push("Missing required 'rubric' object");
  } else {
    const gates = (rubric as Record<string, unknown>)["gates"];
    if (!Array.isArray(gates) || gates.length < 1) {
      errors.push("'rubric.gates' must contain at least 1 gate");
    } else {
      gates.forEach((gate, idx) => {
        if (!gate || typeof gate !== "object" || Array.isArray(gate)) {
          errors.push(`rubric.gates[${idx}] must be an object`);
        }
      });
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

/**
 * Runs the Wiki Quality Firewall CI pipeline:
 * 1. Split contamination & transclusion cycle firewall
 * 2. Fenced code block balance & basic syntax check
 * 3. Formal Gates 1-4 verification on modelica/spice/sysml2/scad fenced blocks
 * 4. Citation reference format check & local scholarly resolution
 * 5. Information density & token count check
 * 6. 13-gram shingle decontamination against rlvr-eval-heldout
 */
export function runWikiQualityFirewall(
  database: LibraryDatabase,
  input: RunWikiQualityFirewallInput,
): WikiQualityFirewallExtendedReport {
  const { frontmatter, bodyMd } = parseYamlFrontmatter(input.bodyMd);
  const cleanBodyMd = bodyMd.trim();
  const fmCitations = Array.isArray(frontmatter["citations"]) ? frontmatter["citations"].map((c) => String(c)) : [];
  const inputCitations = input.citations ?? [];

  const tokenCount = estimateTokenCount(cleanBodyMd);
  const densityScore = computeDensityScore(cleanBodyMd);

  const checks: WikiFirewallCheckResult[] = [];
  const violations: string[] = [];

  // 1. Split & transclusion firewall
  const resolved = resolveMarkdownTransclusions(database, cleanBodyMd, {
    mode: "living",
    stack: [input.slug],
    hostSplit: input.split,
  });

  const splitViolations = resolved.blocks.filter((b) => b.status === "split_violation");
  const cycleErrors = resolved.blocks.filter((b) => b.status === "cycle_error");
  const brokenOrMissing = resolved.blocks.filter((b) => b.status === "missing_target" || b.status === "broken_anchor");

  if (splitViolations.length > 0 || cycleErrors.length > 0) {
    const msgs = [...splitViolations, ...cycleErrors].map((b) => b.errorMessage ?? `${b.status} on ${b.directive.raw}`);
    const msg = msgs.join("; ");
    checks.push({
      name: "transclusion_split_firewall",
      passed: false,
      severity: "error",
      message: msg,
    });
    violations.push(...msgs);
  } else if (brokenOrMissing.length > 0) {
    checks.push({
      name: "transclusion_split_firewall",
      passed: true,
      severity: "warning",
      message: `${brokenOrMissing.length} unresolved redlink/anchor directive(s) detected`,
    });
  } else {
    checks.push({
      name: "transclusion_split_firewall",
      passed: true,
      severity: "info",
      message: "All transclusion directives passed split and DAG cycle checks",
    });
  }

  // 2. Fenced code block balance & syntax check
  const parsedCodeBlocks = parseFencedCodeBlocks(cleanBodyMd);
  const codeCheck = checkFencedCodeBlocks(parsedCodeBlocks);
  if (!codeCheck.ok) {
    const msg = codeCheck.reason ?? "Fenced code block syntax error";
    checks.push({
      name: "fenced_code_syntax",
      passed: false,
      severity: "error",
      message: msg,
    });
    violations.push(msg);
  } else {
    checks.push({
      name: "fenced_code_syntax",
      passed: true,
      severity: "info",
      message: "Fenced code blocks are balanced and syntactically valid",
    });
  }

  // 2b. Formal Gates 1-4 check on domain engineering fenced code blocks
  const formalBlocks = parsedCodeBlocks.blocks.filter((b) => FORMAL_GATE_LANGS.has(b.lang));
  if (formalBlocks.length > 0) {
    let gate1GlrSyntax = true;
    let gate2QudvUnits = true;
    let gate3SmtFeasibility = true;
    let gate4DaeBalance = true;
    const formalDiagnostics: string[] = [];

    for (const block of formalBlocks) {
      const dialect = block.lang === "mo" ? "modelica" : block.lang;
      if (block.code.length > MAX_FORMAL_GATE_BLOCK_CHARS) {
        gate1GlrSyntax = false;
        formalDiagnostics.push(`Gate 1 [Limit]: ${dialect} block exceeds ${MAX_FORMAL_GATE_BLOCK_CHARS} chars`);
        continue;
      }
      try {
        const cert = evaluateFormalGatesForCandidate(block.code, dialect);
        gate1GlrSyntax = gate1GlrSyntax && cert.gate1GlrSyntax;
        gate2QudvUnits = gate2QudvUnits && cert.gate2QudvUnits;
        gate3SmtFeasibility = gate3SmtFeasibility && cert.gate3SmtFeasibility;
        gate4DaeBalance = gate4DaeBalance && cert.gate4DaeBalance;
        if (cert.diagnostics.length > 0) {
          formalDiagnostics.push(...cert.diagnostics);
        }
      } catch (err) {
        gate1GlrSyntax = false;
        formalDiagnostics.push(
          `Formal gate check error (${dialect}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    const formalPassed = gate1GlrSyntax && gate2QudvUnits && gate3SmtFeasibility && gate4DaeBalance;
    const gateSummary = `G1=${gate1GlrSyntax}, G2=${gate2QudvUnits}, G3=${gate3SmtFeasibility}, G4=${gate4DaeBalance}`;
    const msg = formalPassed
      ? `Formal Gates 1-4 passed for ${formalBlocks.length} code block(s) (${gateSummary})`
      : `Formal Gates 1-4 failed (${gateSummary})${formalDiagnostics.length > 0 ? `: ${formalDiagnostics.join("; ")}` : ""}`;

    const formalCheck: WikiFormalGatesCheckResult = {
      name: "formal-gates",
      passed: formalPassed,
      severity: formalPassed ? "info" : "error",
      message: msg,
      gate1GlrSyntax,
      gate2QudvUnits,
      gate3SmtFeasibility,
      gate4DaeBalance,
      blocksEvaluated: formalBlocks.length,
      diagnostics: formalDiagnostics,
    };
    checks.push(formalCheck);
    if (!formalPassed) {
      violations.push(msg);
    }
  }

  // 3. Citation ref format check & scholarly resolution
  const citeCheck = checkCitations(cleanBodyMd, fmCitations, inputCitations);
  const inlineCiteRefs = [...cleanBodyMd.matchAll(/!?\[\[cite:([^\]]*)\]\]/g)]
    .map((m) => (m[1] ?? "").trim())
    .filter(Boolean);
  const allCitations = Array.from(new Set([...inputCitations, ...fmCitations, ...inlineCiteRefs]));
  const resolvedCitations = resolveScholarlyCitations(database, allCitations);

  if (!citeCheck.ok) {
    const msg = citeCheck.reason ?? "Invalid citation format";
    checks.push({
      name: "citation_format",
      passed: false,
      severity: "error",
      message: msg,
    });
    violations.push(msg);
  } else {
    checks.push({
      name: "citation_format",
      passed: true,
      severity: "info",
      message: "Citation references are present and well-formed",
    });
  }

  // 4. Information density & token count check
  if (tokenCount < MIN_TOKEN_COUNT || densityScore < MIN_DENSITY_SCORE) {
    const msg = `Insufficient information density or length (tokens=${tokenCount}, min=${MIN_TOKEN_COUNT}; density=${densityScore}, min=${MIN_DENSITY_SCORE})`;
    checks.push({
      name: "information_density",
      passed: false,
      severity: "error",
      message: msg,
    });
    violations.push(msg);
  } else {
    checks.push({
      name: "information_density",
      passed: true,
      severity: "info",
      message: `Information density check passed (tokens=${tokenCount}, density=${densityScore})`,
    });
  }

  // 5. 13-gram shingle decontamination check against rlvr-eval-heldout
  if (input.split !== "rlvr-eval-heldout") {
    const combinedText = `${cleanBodyMd}\n${resolved.resolvedMd}`;
    const candidateGrams = build13Grams(combinedText);

    let contaminatedSource: string | null = null;
    if (candidateGrams.size > 0) {
      const heldoutArticles = database.db
        .prepare(`SELECT slug, title, body_md FROM wiki_articles WHERE split = 'rlvr-eval-heldout'`)
        .all() as Array<Record<string, unknown>>;

      for (const row of heldoutArticles) {
        const text = `${String(row["title"] ?? "")} ${String(row["body_md"] ?? "")}`;
        if (has13GramOverlap(candidateGrams, text)) {
          contaminatedSource = `wiki:${String(row["slug"])}`;
          break;
        }
      }

      if (!contaminatedSource) {
        const heldoutQa = database.db
          .prepare(`SELECT id, title, body_md, mre_code FROM qa_threads WHERE split = 'rlvr-eval-heldout'`)
          .all() as Array<Record<string, unknown>>;

        for (const row of heldoutQa) {
          const text = `${String(row["title"] ?? "")} ${String(row["body_md"] ?? "")} ${String(row["mre_code"] ?? "")}`;
          if (has13GramOverlap(candidateGrams, text)) {
            contaminatedSource = `qa:${String(row["id"])}`;
            break;
          }
        }
      }

      if (!contaminatedSource) {
        const heldoutCerts = database.db
          .prepare(`SELECT certificate_id, payload_json, certificate_json FROM rlvr_certificates LIMIT 500`)
          .all() as Array<Record<string, unknown>>;

        for (const row of heldoutCerts) {
          const text = `${String(row["payload_json"] ?? "")} ${String(row["certificate_json"] ?? "")}`;
          if (has13GramOverlap(candidateGrams, text)) {
            contaminatedSource = `rlvr_cert:${String(row["certificate_id"])}`;
            break;
          }
        }
      }

      if (!contaminatedSource) {
        const heldoutJobs = database.db
          .prepare(`SELECT job_id, result_json FROM rlvr_eval_jobs WHERE result_json IS NOT NULL LIMIT 500`)
          .all() as Array<Record<string, unknown>>;

        for (const row of heldoutJobs) {
          const text = String(row["result_json"] ?? "");
          if (has13GramOverlap(candidateGrams, text)) {
            contaminatedSource = `rlvr_job:${String(row["job_id"])}`;
            break;
          }
        }
      }
    }

    if (contaminatedSource) {
      const msg = `13-gram eval decontamination failure: overlap detected with held-out item '${contaminatedSource}'`;
      checks.push({
        name: "eval_decontamination_13gram",
        passed: false,
        severity: "error",
        message: msg,
      });
      violations.push(msg);
    } else {
      checks.push({
        name: "eval_decontamination_13gram",
        passed: true,
        severity: "info",
        message: "No 13-gram overlap with rlvr-eval-heldout corpus",
      });
    }
  } else {
    checks.push({
      name: "eval_decontamination_13gram",
      passed: true,
      severity: "info",
      message: "Article is in rlvr-eval-heldout split; decontamination skipped",
    });
  }

  return {
    passed: violations.length === 0,
    tokenCount,
    densityScore,
    checks,
    violations,
    resolvedCitations,
  };
}
