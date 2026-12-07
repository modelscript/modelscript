// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Chatbox Trace Refinery & Hybrid Clusterer.
 *
 * Consumes ONLY public, training-opted-in (`tenant_scope = 'public' AND allow_training_opt_in = 1`)
 * AI interaction traces, scrubs residual PII/paths/tokens, groups episodes by structural
 * engineering fingerprints + TF cosine similarity, synthesizes draft Branched Q&A threads,
 * and publishes or merges curated clusters into `qa_threads` / `qa_branches` / `qa_answers`.
 */

import crypto from "node:crypto";
import type { LibraryDatabase } from "../database.js";
import { redactSensitivePromptText } from "./chat-harvest-pipeline.js";
import type {
  ChatClusterRecord,
  ChatClusterVariantRecord,
  ChatDraftQaSpec,
  ClusterCurationStatus,
  QaBranchOutcome,
} from "./encyclopedia-types.js";

export interface StructuralFingerprint {
  dialect: string;
  primaryErrorCode: string | null;
  primarySymbol: string | null;
  tokens: string[];
}

export interface TraceFingerprintInput {
  dialect?: string | null;
  redacted_prompt?: string | null;
  redactedPrompt?: string | null;
  failure_tags_json?: string | string[] | null;
  failureTags?: string[] | null;
  gate1_to_4_initial_json?: string | Record<string, unknown> | null;
  gateInitial?: Record<string, unknown> | null;
}

export interface ClusteringSweepOptions {
  limit?: number | undefined;
  similarityThreshold?: number | undefined;
}

export interface ClusteringSweepResult {
  processedTraces: number;
  createdClusters: number;
  updatedClusters: number;
  clusterIds: string[];
}

export interface PublishClusterPayload {
  title?: string | undefined;
  bodyMd?: string | undefined;
  mreCode?: string | null | undefined;
  answerMd?: string | undefined;
  codePatch?: string | null | undefined;
  wikiSlug?: string | null | undefined;
  domain?: string | undefined;
  tags?: string[] | undefined;
  branches?:
    | Array<{
        branchTitle: string;
        questionDeltaMd: string;
        answerMd: string;
        codePatch?: string | null | undefined;
        outcome?: QaBranchOutcome | undefined;
      }>
    | undefined;
}

export interface PublishClusterResult {
  qaId: string;
  answerId: string;
  branchIds: string[];
  clusterId: string;
  variantCount: number;
}

export interface MergeClusterResult {
  clusterId: string;
  targetQaId: string;
  linkedVariants: number;
  totalVariantCount: number;
}

export interface ListClustersFilter {
  status?: ClusterCurationStatus | undefined;
  dialect?: string | undefined;
  sort?: "episodes" | "abandon_rate" | "recent" | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

export interface ClusterDetailResult {
  cluster: ChatClusterRecord;
  variants: ChatClusterVariantRecord[];
  variantsByOutcome: Record<string, ChatClusterVariantRecord[]>;
}

export interface RlvrCoreTaskDraft {
  schemaVersion: "1.0.0";
  id: string;
  family: string;
  version: "0.1.0";
  title: string;
  description: string;
  dialect: string;
  seed: number;
  entryFile: string;
  modelName: string;
  parameters: Record<string, number>;
  publicFiles: Array<{
    path: string;
    content: string;
    description: string;
    editable: boolean;
  }>;
  hiddenFiles: Array<{
    path: string;
    content: string;
    description: string;
    editable: boolean;
  }>;
  prompt: string;
  rubric: {
    schemaVersion: "1.0.0";
    passThreshold: number;
    requireNoRewardHacking: boolean;
    gates: Array<{
      id: string;
      kind: string;
      weight: number;
      required: boolean;
      config: Record<string, unknown>;
    }>;
  };
  limits: {
    fuelBudget: number;
    memoryLimitBytes: number;
    timeoutMs: number;
    maxSteps: number;
  };
  metadata: {
    clusterId: string;
    episodeCount: number;
    passRate: number;
    abandonRate: number;
    primaryErrorCode: string | null;
    primarySymbol: string | null;
    pitfalls: string[];
    sourceModels: string[];
  };
}

interface RawAiTraceRow {
  trace_id: string;
  tenant_scope: string;
  dialect: string;
  model_ref: string;
  redacted_prompt: string;
  response_text: string;
  gate1_to_4_initial_json: string | null;
  gate1_to_4_final_json: string | null;
  edit_outcome: string;
  user_fixed_code: string | null;
  user_rating: string | null;
  failure_tags_json: string;
  allow_training_opt_in: number;
  created_at: string;
}

interface RawClusterRow {
  id: string;
  dialect: string | null;
  primary_error_code: string | null;
  primary_symbol: string | null;
  wiki_slug: string | null;
  centroid_terms_json: string;
  episode_count: number;
  pass_rate: number;
  abandon_rate: number;
  draft_qa_json: string | null;
  curation_status: ClusterCurationStatus;
  canonical_qa_id: string | null;
  created_at: string;
  updated_at: string;
}

interface RawVariantRow {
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

const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "this",
  "that",
  "from",
  "into",
  "have",
  "has",
  "had",
  "was",
  "were",
  "are",
  "is",
  "not",
  "can",
  "could",
  "would",
  "should",
  "will",
  "how",
  "why",
  "what",
  "when",
  "where",
  "which",
  "please",
  "help",
  "fix",
  "getting",
  "get",
  "does",
  "did",
  "but",
  "about",
  "there",
  "here",
  "your",
  "you",
  "our",
  "my",
  "code",
  "file",
  "line",
  "error",
  "warning",
  "redacted_secret",
  "redacted_email",
  "redacted_path",
  "redacted_token",
]);

const KNOWN_ERROR_PATTERNS: Array<[RegExp, string]> = [
  [/\bsingular\s+jacobian\b/i, "singular-jacobian"],
  [/\btype\s+mismatch\b/i, "type-mismatch"],
  [/\bunit\s+mismatch\b|\bqudv\s+units\b/i, "unit-mismatch"],
  [/\balgebraic\s+loop\b/i, "algebraic-loop"],
  [/\bindex\s+reduction\b|\bhigh[- ]index\b/i, "index-reduction"],
  [/\boverdetermined\b|\btoo\s+many\s+equations\b/i, "overdetermined"],
  [/\bunderdetermined\b|\btoo\s+few\s+equations\b|\bdae\s+balance\b/i, "underdetermined"],
  [/\bconvergence\s+fail|\bfailed\s+to\s+converge\b|\bnewton\s+iteration/i, "convergence-failure"],
  [/\bdivision\s+by\s+zero\b|\bdivide\s+by\s+zero\b/i, "division-by-zero"],
  [/\bnot\s+plug[- ]compatible\b/i, "not-plug-compatible"],
  [/\bidentifier\s+mismatch\b/i, "identifier-mismatch"],
  [/\bvariable\s+not\s+found\b|\bundeclared\s+variable\b/i, "variable-not-found"],
  [/\bclass\s+not\s+found\b/i, "class-not-found"],
  [/\bduplicate\s+element\b/i, "duplicate-element"],
  [/\bsyntax\s+error\b|\bparse\s+error\b|\bunmatched\b|\bunclosed\b/i, "syntax-error"],
];

const SYMBOL_IGNORE = new Set([
  "Real",
  "Integer",
  "Boolean",
  "String",
  "Modelica",
  "Gate",
  "Syntax",
  "Error",
  "Warning",
  "REDACTED_SECRET",
  "REDACTED_EMAIL",
  "REDACTED_PATH",
  "REDACTED_TOKEN",
]);

function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

/**
 * Scrubs secrets, emails, local home paths, and long hex tokens from chat text.
 */
export function scrubChatText(input: string): string {
  if (!input || typeof input !== "string") return "";
  let out = redactSensitivePromptText(input);
  // Redact local absolute Unix/macOS/Windows home paths before email/token passes
  out = out.replace(/\/(?:home|Users)\/[A-Za-z0-9._-]+(?:\/[^\s"'`),;]+)*/g, "[REDACTED_PATH]");
  out = out.replace(/[A-Za-z]:\\Users\\[^\\\s"'`),;]+(?:\\[^\s"'`),;]+)*/gi, "[REDACTED_PATH]");
  out = out.replace(/[A-Za-z]:\/Users\/[^/\s"'`),;]+(?:\/[^\s"'`),;]+)*/gi, "[REDACTED_PATH]");
  // Redact email addresses
  out = out.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]");
  // Redact long hex tokens (24+ hex chars, optional 0x prefix)
  out = out.replace(/\b(?:0x)?[0-9a-fA-F]{24,}\b/g, "[REDACTED_TOKEN]");
  return out.slice(0, 8000);
}

function parseGateObject(raw: string | Record<string, unknown> | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const parsed = safeJsonParse<unknown>(raw, null);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  }
  return typeof raw === "object" && !Array.isArray(raw) ? raw : null;
}

function parseFailureTags(raw: string | string[] | null | undefined): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim());
  }
  const parsed = safeJsonParse<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((t): t is string => typeof t === "string" && t.trim().length > 0).map((t) => t.trim());
}

function tokenizeForClustering(text: string): string[] {
  const cleaned = text.replace(/\[REDACTED_[A-Z_]+\]/g, " ").toLowerCase();
  const rawTokens = cleaned.match(/[a-z0-9_]+/g) ?? [];
  const tokens: string[] = [];
  for (const tok of rawTokens) {
    if (tok.length < 2) continue;
    if (STOPWORDS.has(tok)) continue;
    if (/^\d+$/.test(tok)) continue;
    tokens.push(tok);
    if (tokens.length >= 250) break;
  }
  return tokens;
}

/**
 * Extracts a structural fingerprint `(dialect, primaryErrorCode, primarySymbol, tokens)`
 * from a chat trace's prompt, failure tags, and initial formal gate diagnostics.
 */
export function extractStructuralFingerprint(trace: TraceFingerprintInput): StructuralFingerprint {
  const dialect = (trace.dialect ?? "modelica").trim().toLowerCase() || "modelica";
  const prompt = (trace.redacted_prompt ?? trace.redactedPrompt ?? "").trim();
  const tags = parseFailureTags(trace.failureTags ?? trace.failure_tags_json);
  const gateObj = parseGateObject(trace.gateInitial ?? trace.gate1_to_4_initial_json);
  const diagnostics = Array.isArray(gateObj?.["diagnostics"])
    ? gateObj["diagnostics"].filter((d): d is string => typeof d === "string")
    : [];

  const searchSources = [...tags, ...diagnostics, prompt];

  // 1. Primary error code
  let primaryErrorCode: string | null = null;
  for (const src of searchSources) {
    const codeMatch = src.match(/\b([ME]\d{4})\b/i);
    if (codeMatch?.[1]) {
      primaryErrorCode = codeMatch[1].toUpperCase();
      break;
    }
  }
  if (!primaryErrorCode) {
    for (const src of searchSources) {
      for (const [pattern, label] of KNOWN_ERROR_PATTERNS) {
        if (pattern.test(src)) {
          primaryErrorCode = label;
          break;
        }
      }
      if (primaryErrorCode) break;
    }
  }
  if (!primaryErrorCode && tags.length > 0) {
    primaryErrorCode = tags[0]!.toLowerCase().replace(/\s+/g, "-");
  }
  if (!primaryErrorCode && gateObj) {
    if (gateObj["gate1GlrSyntax"] === false) primaryErrorCode = "gate1-glr-syntax";
    else if (gateObj["gate2QudvUnits"] === false) primaryErrorCode = "gate2-qudv-units";
    else if (gateObj["gate3SmtFeasibility"] === false) primaryErrorCode = "gate3-smt-feasibility";
    else if (gateObj["gate4DaeBalance"] === false) primaryErrorCode = "gate4-dae-balance";
  }

  // 2. Primary symbol
  let primarySymbol: string | null = null;
  const combinedDiagAndPrompt = [...diagnostics, prompt].join("\n");

  // Qualified stdlib/dotted path (e.g., Modelica.Electrical.Analog.Basic.Resistor)
  const dottedMatch = combinedDiagAndPrompt.match(
    /\b((?:Modelica|Buildings|ThermoPower|SPICE)\.[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+)\b/,
  );
  if (dottedMatch?.[1]) {
    primarySymbol = dottedMatch[1];
  }

  // Quoted identifier in diagnostics/prompt (e.g., 'R1', 'theta', `Pendulum`)
  if (!primarySymbol) {
    const quotedRegex = /['`]([A-Za-z_][A-Za-z0-9_.]*)['`]/g;
    let qm: RegExpExecArray | null;
    while ((qm = quotedRegex.exec(combinedDiagAndPrompt)) !== null) {
      const candidate = qm[1]!;
      if (!SYMBOL_IGNORE.has(candidate) && candidate.length >= 2) {
        primarySymbol = candidate;
        break;
      }
    }
  }

  // Modelica / SPICE / OpenSCAD entity declaration
  if (!primarySymbol) {
    const declMatch = combinedDiagAndPrompt.match(
      /\b(?:model|block|class|connector|package|record|function|module|\.subckt)\s+([A-Za-z_]\w*)\b/i,
    );
    if (declMatch?.[1] && !SYMBOL_IGNORE.has(declMatch[1])) {
      primarySymbol = declMatch[1];
    }
  }

  // Function call / derivative target e.g. der(theta) or connect(p, n)
  if (!primarySymbol) {
    const derMatch = combinedDiagAndPrompt.match(/\bder\(\s*([A-Za-z_]\w*)\s*\)/);
    if (derMatch?.[1] && !SYMBOL_IGNORE.has(derMatch[1])) {
      primarySymbol = derMatch[1];
    }
  }

  // Fallback: CamelCase or snake_case identifier
  if (!primarySymbol) {
    const identMatch = combinedDiagAndPrompt.match(/\b([A-Z][a-z]+[A-Z][A-Za-z0-9_]*|[a-z]+_[a-z0-9_]+)\b/);
    if (identMatch?.[1] && !SYMBOL_IGNORE.has(identMatch[1])) {
      primarySymbol = identMatch[1];
    }
  }

  // 3. Token bag
  const tokenText = [prompt, tags.join(" "), diagnostics.join(" ")].join(" ");
  const tokens = tokenizeForClustering(tokenText);
  if (primaryErrorCode) {
    tokens.push(primaryErrorCode.toLowerCase());
  }
  if (primarySymbol) {
    tokens.push(primarySymbol.toLowerCase());
    for (const seg of primarySymbol.split(".")) {
      if (seg.length >= 2) tokens.push(seg.toLowerCase());
    }
  }

  return {
    dialect,
    primaryErrorCode,
    primarySymbol,
    tokens,
  };
}

/**
 * Computes term-frequency bag-of-tokens cosine similarity in [0, 1].
 */
export function computeTokenCosineSimilarity(a: string[], b: string[]): number {
  const freqA = new Map<string, number>();
  const freqB = new Map<string, number>();

  for (const raw of a) {
    const tok = raw.trim().toLowerCase();
    if (!tok) continue;
    freqA.set(tok, (freqA.get(tok) ?? 0) + 1);
  }
  for (const raw of b) {
    const tok = raw.trim().toLowerCase();
    if (!tok) continue;
    freqB.set(tok, (freqB.get(tok) ?? 0) + 1);
  }

  if (freqA.size === 0 || freqB.size === 0) {
    return 0;
  }

  let dot = 0;
  let normA = 0;
  let normB = 0;

  for (const [tok, countA] of freqA) {
    normA += countA * countA;
    const countB = freqB.get(tok);
    if (countB !== undefined) {
      dot += countA * countB;
    }
  }
  for (const countB of freqB.values()) {
    normB += countB * countB;
  }

  if (normA === 0 || normB === 0) {
    return 0;
  }
  const sim = dot / (Math.sqrt(normA) * Math.sqrt(normB));
  return Math.max(0, Math.min(1, Number(sim.toFixed(6))));
}

function didAllFormalGatesPass(rawGate: string | null | undefined): boolean {
  const gate = parseGateObject(rawGate);
  if (!gate) return false;
  return (
    gate["gate1GlrSyntax"] === true &&
    gate["gate2QudvUnits"] === true &&
    gate["gate3SmtFeasibility"] === true &&
    gate["gate4DaeBalance"] === true
  );
}

function classifyTraceOutcome(trace: RawAiTraceRow): {
  outcome: string;
  isPass: boolean;
  isAbandoned: boolean;
} {
  const editOutcome = (trace.edit_outcome || "none").trim().toLowerCase();
  const finalPassed = didAllFormalGatesPass(trace.gate1_to_4_final_json);
  const rating = (trace.user_rating || "").trim().toLowerCase();

  if (editOutcome === "manual_fixed") {
    return { outcome: "manual_fixed", isPass: true, isAbandoned: false };
  }
  if (editOutcome === "accepted") {
    return { outcome: "accepted", isPass: true, isAbandoned: false };
  }
  if (editOutcome === "reverted") {
    return { outcome: "reverted", isPass: false, isAbandoned: true };
  }
  if (finalPassed || rating === "up") {
    return { outcome: "passed", isPass: true, isAbandoned: false };
  }
  return { outcome: "abandoned", isPass: false, isAbandoned: true };
}

function extractFirstCodeBlock(text: string): string | null {
  if (!text) return null;
  const fenced = text.match(/```(?:[a-zA-Z0-9_+-]*)\n([\s\S]*?)```/);
  if (fenced?.[1]?.trim()) {
    return fenced[1].trim();
  }
  const modelicaBlock = text.match(
    /\b(?:model|block|connector|package|record|function)\s+[A-Za-z_]\w*[\s\S]*?\bend\s+[A-Za-z_]\w*\s*;/,
  );
  if (modelicaBlock?.[0]?.trim()) {
    return modelicaBlock[0].trim();
  }
  const spiceBlock = text.match(/^\s*\.subckt\b[\s\S]*?\.ends\b[^\n]*/im);
  if (spiceBlock?.[0]?.trim()) {
    return spiceBlock[0].trim();
  }
  return null;
}

function summarizePromptTitle(
  dialect: string,
  primaryErrorCode: string | null,
  primarySymbol: string | null,
  prompt: string,
): string {
  const firstLine =
    prompt
      .replace(/```[\s\S]*?```/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .split(/[.!?\n]/)[0]
      ?.trim() ?? "";
  const shortSummary = firstLine.slice(0, 72) || "Engineering diagnostic inquiry";
  const prefixParts = [dialect.toUpperCase()];
  if (primaryErrorCode) prefixParts.push(primaryErrorCode);
  if (primarySymbol) prefixParts.push(primarySymbol);
  return `[${prefixParts.join(" · ")}] ${shortSummary}`.slice(0, 160);
}

function computeTopCentroidTerms(tokenBags: string[][], topK = 25): string[] {
  const counts = new Map<string, number>();
  for (const bag of tokenBags) {
    for (const tok of bag) {
      const normalized = tok.trim().toLowerCase();
      if (!normalized) continue;
      counts.set(normalized, (counts.get(normalized) ?? 0) + 1);
    }
  }
  return Array.from(counts.entries())
    .sort((a, b) => (b[1] !== a[1] ? b[1] - a[1] : a[0].localeCompare(b[0])))
    .slice(0, topK)
    .map(([term]) => term);
}

interface VariantSynthesisInput {
  traceId: string;
  redactedPrompt: string;
  redactedResponse: string | null;
  errorContext: string | null;
  outcome: string;
  sourceModel: string | null;
  similarityScore: number;
  userFixedCode: string | null;
  gateFinalPassed: boolean;
}

function synthesizeClusterDraftQa(
  dialect: string,
  primaryErrorCode: string | null,
  primarySymbol: string | null,
  variants: VariantSynthesisInput[],
): ChatDraftQaSpec {
  const sourceModels = Array.from(
    new Set(variants.map((v) => v.sourceModel?.trim()).filter((m): m is string => Boolean(m))),
  );

  // Rank passing variants: manual_fixed + gateFinalPassed > manual_fixed > accepted + gateFinalPassed > accepted > passed
  const scoreWinning = (v: VariantSynthesisInput): number => {
    if (v.outcome === "manual_fixed") return v.gateFinalPassed ? 5 : 4;
    if (v.outcome === "accepted") return v.gateFinalPassed ? 3 : 2;
    if (v.outcome === "passed") return v.gateFinalPassed ? 2 : 1;
    return 0;
  };

  const passing = variants.filter((v) => scoreWinning(v) > 0).sort((a, b) => scoreWinning(b) - scoreWinning(a));
  const failing = variants.filter((v) => scoreWinning(v) === 0);

  const canonicalVariant = [...variants].sort((a, b) => b.similarityScore - a.similarityScore)[0] ?? variants[0];
  const canonicalPrompt = canonicalVariant?.redactedPrompt ?? "";

  const title = summarizePromptTitle(dialect, primaryErrorCode, primarySymbol, canonicalPrompt);

  const questionLines: string[] = [canonicalPrompt];
  if (primaryErrorCode || primarySymbol) {
    questionLines.push(
      "",
      `**Context:** dialect=\`${dialect}\`${primaryErrorCode ? `, error=\`${primaryErrorCode}\`` : ""}${
        primarySymbol ? `, symbol=\`${primarySymbol}\`` : ""
      } (clustered from ${variants.length} public opt-in episode${variants.length === 1 ? "" : "s"}).`,
    );
  }
  const questionMd = questionLines.join("\n").trim();

  let mreCode: string | null = null;
  for (const v of variants) {
    const extracted = extractFirstCodeBlock(v.redactedPrompt);
    if (extracted) {
      mreCode = extracted;
      break;
    }
  }

  const winner = passing[0];
  let answerMd =
    "No compiler-verified solution has been confirmed in this cluster yet. Inspect the pitfall branches below or promote this cluster to RLVR.";
  let codePatch: string | null = null;

  if (winner) {
    if (winner.userFixedCode) {
      answerMd = winner.redactedResponse
        ? `${winner.redactedResponse}\n\n**Verified Fix:**\n\`\`\`${dialect}\n${winner.userFixedCode}\n\`\`\``
        : `\`\`\`${dialect}\n${winner.userFixedCode}\n\`\`\``;
      codePatch = extractFirstCodeBlock(winner.userFixedCode) ?? winner.userFixedCode.trim();
    } else {
      answerMd = winner.redactedResponse || "Accepted engineering solution.";
      codePatch = extractFirstCodeBlock(answerMd);
    }
  }

  const branches: ChatDraftQaSpec["branches"] = [];
  const seenBranchTexts = new Set<string>();
  if (winner) {
    seenBranchTexts.add((winner.userFixedCode || winner.redactedResponse || "").trim().slice(0, 180));
  }

  // Add unique verified alternative branches
  let altIdx = 1;
  for (const alt of passing.slice(1)) {
    const altAnswer = alt.userFixedCode || alt.redactedResponse || "";
    const sig = altAnswer.trim().slice(0, 180);
    if (!sig || seenBranchTexts.has(sig)) continue;
    seenBranchTexts.add(sig);
    branches.push({
      branchTitle: `Alternative Verified Fix #${altIdx++}${alt.sourceModel ? ` (${alt.sourceModel})` : ""}`,
      questionDeltaMd: alt.redactedPrompt.slice(0, 400),
      answerMd: altAnswer,
      codePatch: extractFirstCodeBlock(altAnswer) ?? (alt.userFixedCode ? alt.userFixedCode.trim() : null),
      outcome: "verified_solution",
    });
    if (branches.length >= 4) break;
  }

  // Capture failing / reverted attempts as pitfall_negative branches and pitfalls list
  const pitfalls: string[] = [];
  const seenPitfalls = new Set<string>();
  let pitIdx = 1;
  for (const fail of failing) {
    const failResp = (fail.redactedResponse || "").trim();
    const pitfallSummary = failResp
      ? `Avoid (${fail.outcome}${fail.sourceModel ? `, ${fail.sourceModel}` : ""}): ${failResp.replace(/\s+/g, " ").slice(0, 220)}`
      : `Unresolved ${fail.outcome} attempt for prompt: ${fail.redactedPrompt.replace(/\s+/g, " ").slice(0, 160)}`;
    if (!seenPitfalls.has(pitfallSummary)) {
      seenPitfalls.add(pitfallSummary);
      pitfalls.push(pitfallSummary);
    }
    const branchSig = (failResp || fail.redactedPrompt).slice(0, 180);
    if (!seenBranchTexts.has(branchSig) && branches.length < 8) {
      seenBranchTexts.add(branchSig);
      branches.push({
        branchTitle: `Pitfall #${pitIdx++}: ${fail.outcome}${fail.sourceModel ? ` (${fail.sourceModel})` : ""}`,
        questionDeltaMd: fail.redactedPrompt.slice(0, 400),
        answerMd: failResp || "Attempt was reverted or abandoned without passing formal gates.",
        codePatch: extractFirstCodeBlock(failResp),
        outcome: "pitfall_negative",
      });
    }
  }

  return {
    title,
    questionMd,
    mreCode,
    answerMd,
    codePatch,
    branches,
    pitfalls,
    sourceModels,
  };
}

function mapClusterRow(row: RawClusterRow): ChatClusterRecord {
  return {
    id: row.id,
    dialect: row.dialect,
    primaryErrorCode: row.primary_error_code,
    primarySymbol: row.primary_symbol,
    wikiSlug: row.wiki_slug,
    centroidTerms: safeJsonParse<string[]>(row.centroid_terms_json, []),
    episodeCount: Number(row.episode_count ?? 0),
    passRate: Number(row.pass_rate ?? 0),
    abandonRate: Number(row.abandon_rate ?? 0),
    draftQa: row.draft_qa_json ? safeJsonParse<ChatDraftQaSpec | null>(row.draft_qa_json, null) : null,
    curationStatus: row.curation_status,
    canonicalQaId: row.canonical_qa_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapVariantRow(row: RawVariantRow): ChatClusterVariantRecord {
  return {
    id: row.id,
    clusterId: row.cluster_id,
    canonicalQaId: row.canonical_qa_id,
    branchId: row.branch_id,
    traceId: row.trace_id,
    redactedPrompt: row.redacted_prompt,
    redactedResponse: row.redacted_response,
    errorContext: row.error_context,
    outcome: row.outcome,
    sourceModel: row.source_model,
    tenantScope: row.tenant_scope,
    allowTrainingOptIn: Number(row.allow_training_opt_in) === 1,
    similarityScore: Number(row.similarity_score ?? 1),
    createdAt: row.created_at,
  };
}

/**
 * Queries ONLY `tenant_scope = 'public' AND allow_training_opt_in = 1` traces not yet
 * assigned to `chat_cluster_variants`, clusters them by structural fingerprint + TF cosine
 * similarity, and updates `chat_episode_clusters` + `chat_cluster_variants`.
 */
export function runChatTraceClusteringSweep(
  database: LibraryDatabase,
  options?: ClusteringSweepOptions,
): ClusteringSweepResult {
  const limit = Math.max(1, Math.min(1000, Math.floor(options?.limit ?? 200)));
  const explicitThreshold = options?.similarityThreshold;

  // CRITICAL PRIVACY GATE: strictly public + explicit opt-in only.
  const eligibleTraces = database.db
    .prepare(
      `SELECT t.trace_id, t.tenant_scope, t.dialect, t.model_ref, t.redacted_prompt,
              t.response_text, t.gate1_to_4_initial_json, t.gate1_to_4_final_json,
              t.edit_outcome, t.user_fixed_code, t.user_rating, t.failure_tags_json,
              t.allow_training_opt_in, t.created_at
       FROM ai_interaction_traces t
       WHERE t.tenant_scope = 'public'
         AND t.allow_training_opt_in = 1
         AND NOT EXISTS (
           SELECT 1 FROM chat_cluster_variants v WHERE v.trace_id = t.trace_id
         )
       ORDER BY t.created_at ASC, t.trace_id ASC
       LIMIT ?`,
    )
    .all(limit) as RawAiTraceRow[];

  if (eligibleTraces.length === 0) {
    return {
      processedTraces: 0,
      createdClusters: 0,
      updatedClusters: 0,
      clusterIds: [],
    };
  }

  interface WorkingCluster {
    id: string;
    dialect: string;
    primaryErrorCode: string | null;
    primarySymbol: string | null;
    tokenBags: string[][];
    isNew: boolean;
    dirty: boolean;
  }

  const existingClusterRows = database.db
    .prepare(
      `SELECT * FROM chat_episode_clusters
       WHERE curation_status IN ('pending', 'in_review')`,
    )
    .all() as RawClusterRow[];

  const workingClusters: WorkingCluster[] = existingClusterRows.map((c) => {
    const existingVariants = database.db
      .prepare(`SELECT redacted_prompt, error_context FROM chat_cluster_variants WHERE cluster_id = ?`)
      .all(c.id) as Array<{ redacted_prompt: string; error_context: string | null }>;
    const tokenBags = existingVariants.map((ev) => {
      const ctx = safeJsonParse<{ failureTags?: string[]; gateDiagnostics?: string[] }>(ev.error_context, {});
      return extractStructuralFingerprint({
        dialect: c.dialect ?? "modelica",
        redacted_prompt: ev.redacted_prompt,
        failureTags: ctx.failureTags ?? [],
        gateInitial: ctx.gateDiagnostics ? { diagnostics: ctx.gateDiagnostics } : null,
      }).tokens;
    });
    if (tokenBags.length === 0) {
      const centroid = safeJsonParse<string[]>(c.centroid_terms_json, []);
      if (centroid.length > 0) tokenBags.push(centroid);
    }
    return {
      id: c.id,
      dialect: (c.dialect ?? "modelica").toLowerCase(),
      primaryErrorCode: c.primary_error_code,
      primarySymbol: c.primary_symbol,
      tokenBags,
      isNew: false,
      dirty: false,
    };
  });

  const createdClusterIds = new Set<string>();
  const updatedClusterIds = new Set<string>();
  let processedTraces = 0;

  const insertClusterStmt = database.db.prepare(
    `INSERT INTO chat_episode_clusters (
       id, dialect, primary_error_code, primary_symbol, centroid_terms_json,
       episode_count, pass_rate, abandon_rate, curation_status
     ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, 'pending')`,
  );

  const insertVariantStmt = database.db.prepare(
    `INSERT INTO chat_cluster_variants (
       cluster_id, canonical_qa_id, branch_id, trace_id, redacted_prompt,
       redacted_response, error_context, outcome, source_model,
       tenant_scope, allow_training_opt_in, similarity_score
     ) VALUES (?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );

  const updateClusterStmt = database.db.prepare(
    `UPDATE chat_episode_clusters
     SET centroid_terms_json = ?,
         episode_count = ?,
         pass_rate = ?,
         abandon_rate = ?,
         draft_qa_json = ?,
         updated_at = datetime('now')
     WHERE id = ?`,
  );

  database.db.transaction(() => {
    for (const row of eligibleTraces) {
      // Defense-in-depth privacy check
      if (row.tenant_scope !== "public" || Number(row.allow_training_opt_in) !== 1) {
        continue;
      }

      const scrubbedPrompt = scrubChatText(row.redacted_prompt ?? "");
      const scrubbedResponse = row.response_text ? scrubChatText(row.response_text) : null;
      const scrubbedFixedCode = row.user_fixed_code ? scrubChatText(row.user_fixed_code) : null;
      const fp = extractStructuralFingerprint({
        dialect: row.dialect,
        redacted_prompt: scrubbedPrompt,
        failure_tags_json: row.failure_tags_json,
        gate1_to_4_initial_json: row.gate1_to_4_initial_json,
      });

      const { outcome } = classifyTraceOutcome(row);
      const failureTags = parseFailureTags(row.failure_tags_json);
      const gateInitObj = parseGateObject(row.gate1_to_4_initial_json);
      const gateDiagnostics = Array.isArray(gateInitObj?.["diagnostics"])
        ? gateInitObj["diagnostics"].filter((d): d is string => typeof d === "string").map(scrubChatText)
        : [];
      const gateFinalPassed = didAllFormalGatesPass(row.gate1_to_4_final_json);

      const errorContextJson = JSON.stringify({
        errorCode: fp.primaryErrorCode,
        symbol: fp.primarySymbol,
        failureTags,
        gateDiagnostics,
        gateFinalPassed,
        ...(scrubbedFixedCode ? { userFixedCode: scrubbedFixedCode } : {}),
      });

      // Find best matching pending/in_review cluster
      let bestCluster: WorkingCluster | null = null;
      let bestScore = -1;

      for (const candidate of workingClusters) {
        if (candidate.dialect !== fp.dialect) continue;
        if (candidate.primaryErrorCode !== fp.primaryErrorCode) continue;
        if (candidate.primarySymbol !== fp.primarySymbol) continue;

        const bothExactNonNull = Boolean(
          fp.primaryErrorCode &&
          fp.primarySymbol &&
          candidate.primaryErrorCode === fp.primaryErrorCode &&
          candidate.primarySymbol === fp.primarySymbol,
        );
        const threshold = explicitThreshold !== undefined ? explicitThreshold : bothExactNonNull ? 0.25 : 0.35;

        const clusterTokenBag = candidate.tokenBags.flat();
        const similarity = computeTokenCosineSimilarity(fp.tokens, clusterTokenBag);
        if (similarity >= threshold && similarity > bestScore) {
          bestScore = similarity;
          bestCluster = candidate;
        }
      }

      if (!bestCluster) {
        const newId = `cl_${crypto.randomBytes(10).toString("hex")}`;
        insertClusterStmt.run(
          newId,
          fp.dialect,
          fp.primaryErrorCode,
          fp.primarySymbol,
          JSON.stringify(computeTopCentroidTerms([fp.tokens])),
        );
        bestCluster = {
          id: newId,
          dialect: fp.dialect,
          primaryErrorCode: fp.primaryErrorCode,
          primarySymbol: fp.primarySymbol,
          tokenBags: [fp.tokens],
          isNew: true,
          dirty: true,
        };
        workingClusters.push(bestCluster);
        createdClusterIds.add(newId);
        bestScore = 1.0;
      } else {
        bestCluster.tokenBags.push(fp.tokens);
        bestCluster.dirty = true;
        if (!bestCluster.isNew) {
          updatedClusterIds.add(bestCluster.id);
        }
      }

      insertVariantStmt.run(
        bestCluster.id,
        row.trace_id,
        scrubbedPrompt,
        scrubbedResponse,
        errorContextJson,
        outcome,
        row.model_ref?.trim() || null,
        row.tenant_scope,
        1,
        bestScore,
      );
      processedTraces++;
    }

    // Recompute stats, centroids, and draft_qa_json for every dirty cluster
    for (const cluster of workingClusters) {
      if (!cluster.dirty) continue;

      const variantsWithTrace = database.db
        .prepare(
          `SELECT v.*, t.edit_outcome, t.user_rating, t.user_fixed_code, t.gate1_to_4_final_json
           FROM chat_cluster_variants v
           LEFT JOIN ai_interaction_traces t ON t.trace_id = v.trace_id
           WHERE v.cluster_id = ?
           ORDER BY v.id ASC`,
        )
        .all(cluster.id) as Array<
        RawVariantRow & {
          edit_outcome: string | null;
          user_rating: string | null;
          user_fixed_code: string | null;
          gate1_to_4_final_json: string | null;
        }
      >;

      const total = variantsWithTrace.length;
      let passCount = 0;
      let abandonCount = 0;
      const synthInputs: VariantSynthesisInput[] = [];

      for (const vr of variantsWithTrace) {
        const ctx = safeJsonParse<{ gateFinalPassed?: boolean; userFixedCode?: string }>(vr.error_context, {});
        const gateFinalPassed = ctx.gateFinalPassed ?? didAllFormalGatesPass(vr.gate1_to_4_final_json);
        const isPass =
          vr.outcome === "accepted" || vr.outcome === "manual_fixed" || vr.outcome === "passed" || gateFinalPassed;
        if (isPass) {
          passCount++;
        } else {
          abandonCount++;
        }
        const fixedCode = ctx.userFixedCode ?? (vr.user_fixed_code ? scrubChatText(vr.user_fixed_code) : null);

        synthInputs.push({
          traceId: vr.trace_id,
          redactedPrompt: vr.redacted_prompt,
          redactedResponse: vr.redacted_response,
          errorContext: vr.error_context,
          outcome: vr.outcome,
          sourceModel: vr.source_model,
          similarityScore: Number(vr.similarity_score ?? 1),
          userFixedCode: fixedCode,
          gateFinalPassed,
        });
      }

      const passRate = total > 0 ? Number((passCount / total).toFixed(4)) : 0;
      const abandonRate = total > 0 ? Number((abandonCount / total).toFixed(4)) : 0;
      const centroidTerms = computeTopCentroidTerms(cluster.tokenBags);
      const draftQa = synthesizeClusterDraftQa(
        cluster.dialect,
        cluster.primaryErrorCode,
        cluster.primarySymbol,
        synthInputs,
      );

      updateClusterStmt.run(
        JSON.stringify(centroidTerms),
        total,
        passRate,
        abandonRate,
        JSON.stringify(draftQa),
        cluster.id,
      );
    }
  })();

  const allTouched = Array.from(new Set([...createdClusterIds, ...updatedClusterIds]));
  return {
    processedTraces,
    createdClusters: createdClusterIds.size,
    updatedClusters: updatedClusterIds.size,
    clusterIds: allTouched,
  };
}

export class CurationNotFoundError extends Error {
  readonly statusCode = 404;
}

export class CurationConflictError extends Error {
  readonly statusCode = 409;
}

/**
 * Publishes a cluster into a canonical `qa_threads` entry with accepted `qa_answers`,
 * `qa_branches`, updated `chat_episode_clusters`, and links ALL `chat_cluster_variants`
 * rows for `clusterId` to `canonical_qa_id = qaId`.
 */
export function publishClusterToQa(
  database: LibraryDatabase,
  clusterId: string,
  payload: PublishClusterPayload,
  curatorUserId: number | null,
): PublishClusterResult {
  const clusterRow = database.db.prepare(`SELECT * FROM chat_episode_clusters WHERE id = ?`).get(clusterId) as
    RawClusterRow | undefined;

  if (!clusterRow) {
    throw new CurationNotFoundError(`Cluster '${clusterId}' not found`);
  }
  if (clusterRow.curation_status === "published" && clusterRow.canonical_qa_id) {
    throw new CurationConflictError(`Cluster '${clusterId}' is already published as '${clusterRow.canonical_qa_id}'`);
  }
  if (clusterRow.curation_status === "merged" && clusterRow.canonical_qa_id) {
    throw new CurationConflictError(`Cluster '${clusterId}' is already merged into '${clusterRow.canonical_qa_id}'`);
  }

  const variants = database.db
    .prepare(`SELECT * FROM chat_cluster_variants WHERE cluster_id = ? ORDER BY id ASC`)
    .all(clusterId) as RawVariantRow[];

  const draftQa = clusterRow.draft_qa_json
    ? safeJsonParse<ChatDraftQaSpec | null>(clusterRow.draft_qa_json, null)
    : null;

  const sourceModels = Array.from(
    new Set(
      [
        ...variants.map((v) => v.source_model?.trim()).filter((m): m is string => Boolean(m)),
        ...(draftQa?.sourceModels ?? []),
      ].filter(Boolean),
    ),
  );

  const dialect = (clusterRow.dialect || "modelica").trim().toLowerCase() || "modelica";
  const domain = payload.domain?.trim() || dialect;
  const wikiSlug = payload.wikiSlug !== undefined ? payload.wikiSlug : clusterRow.wiki_slug;
  const title =
    payload.title?.trim() ||
    draftQa?.title ||
    `[${dialect.toUpperCase()}] ${clusterRow.primary_error_code ?? "Cluster"} ${clusterRow.primary_symbol ?? ""}`.trim();
  const bodyMd = payload.bodyMd?.trim() || draftQa?.questionMd || variants[0]?.redacted_prompt || title;
  const mreCode = payload.mreCode !== undefined ? payload.mreCode : (draftQa?.mreCode ?? null);
  const answerMd =
    payload.answerMd?.trim() ||
    draftQa?.answerMd ||
    "Curated solution synthesized from public opted-in engineering chat episodes.";
  const codePatch = payload.codePatch !== undefined ? payload.codePatch : (draftQa?.codePatch ?? null);
  const tags = Array.isArray(payload.tags)
    ? payload.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : Array.from(
        new Set([dialect, clusterRow.primary_error_code ?? "", clusterRow.primary_symbol ?? ""].filter(Boolean)),
      );

  const branchesInput = payload.branches ?? draftQa?.branches ?? [];
  const variantCount = variants.length > 0 ? variants.length : Number(clusterRow.episode_count ?? 1);
  const qaId = `qa_${crypto.randomBytes(8).toString("hex")}`;
  const answerId = `ans_${crypto.randomBytes(8).toString("hex")}`;
  const branchIds: string[] = [];

  const isCompilerVerified =
    variants.some((v) => {
      const ctx = safeJsonParse<{ gateFinalPassed?: boolean }>(v.error_context, {});
      return Boolean(ctx.gateFinalPassed) || v.outcome === "manual_fixed";
    }) || Boolean(codePatch)
      ? 1
      : 0;

  database.db.transaction(() => {
    database.db
      .prepare(
        `INSERT INTO qa_threads (
           id, wiki_slug, domain, space_id, title, body_md, mre_code, dialect,
           tags_json, status, accepted_answer_id, author_id, variant_count,
           split, source_models_json
         ) VALUES (?, ?, ?, NULL, ?, ?, ?, ?, ?, 'answered', ?, ?, ?, 'sft', ?)`,
      )
      .run(
        qaId,
        wikiSlug ?? null,
        domain,
        title,
        bodyMd,
        mreCode,
        dialect,
        JSON.stringify(tags),
        answerId,
        curatorUserId,
        variantCount,
        JSON.stringify(sourceModels),
      );

    database.db
      .prepare(
        `INSERT INTO qa_answers (
           id, thread_id, branch_id, body_md, code_patch, author_id,
           is_accepted, is_compiler_verified, dpo_role
         ) VALUES (?, ?, NULL, ?, ?, ?, 1, ?, 'chosen')`,
      )
      .run(answerId, qaId, answerMd, codePatch, curatorUserId, isCompilerVerified);

    const insertBranchStmt = database.db.prepare(
      `INSERT INTO qa_branches (
         id, thread_id, parent_branch_id, branch_title, question_delta_md,
         answer_md, code_patch, outcome, author_id
       ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
    );

    for (const br of branchesInput) {
      const brId = `br_${crypto.randomBytes(8).toString("hex")}`;
      const outcome: QaBranchOutcome =
        br.outcome === "verified_solution" || br.outcome === "pitfall_negative" || br.outcome === "open"
          ? br.outcome
          : "open";
      insertBranchStmt.run(
        brId,
        qaId,
        br.branchTitle.trim() || "Follow-up branch",
        br.questionDeltaMd.trim() || bodyMd,
        br.answerMd.trim() || answerMd,
        br.codePatch ?? null,
        outcome,
        curatorUserId,
      );
      branchIds.push(brId);
    }

    database.db
      .prepare(
        `UPDATE chat_episode_clusters
         SET curation_status = 'published',
             canonical_qa_id = ?,
             wiki_slug = COALESCE(?, wiki_slug),
             updated_at = datetime('now')
         WHERE id = ?`,
      )
      .run(qaId, wikiSlug ?? null, clusterId);

    database.db
      .prepare(
        `UPDATE chat_cluster_variants
         SET canonical_qa_id = ?
         WHERE cluster_id = ?`,
      )
      .run(qaId, clusterId);
  })();

  return {
    qaId,
    answerId,
    branchIds,
    clusterId,
    variantCount,
  };
}

/**
 * Marks a cluster as `'merged'`, links all its `chat_cluster_variants` to `targetQaId`,
 * and updates `qa_threads.variant_count` and `source_models_json`.
 */
export function mergeClusterIntoQa(
  database: LibraryDatabase,
  clusterId: string,
  targetQaId: string,
): MergeClusterResult {
  const clusterRow = database.db.prepare(`SELECT * FROM chat_episode_clusters WHERE id = ?`).get(clusterId) as
    RawClusterRow | undefined;

  if (!clusterRow) {
    throw new CurationNotFoundError(`Cluster '${clusterId}' not found`);
  }

  const qaRow = database.db
    .prepare(`SELECT id, variant_count, source_models_json FROM qa_threads WHERE id = ?`)
    .get(targetQaId) as { id: string; variant_count: number; source_models_json: string } | undefined;

  if (!qaRow) {
    throw new CurationNotFoundError(`Target QA thread '${targetQaId}' not found`);
  }

  let linkedVariants = 0;
  let totalVariantCount = 0;

  database.db.transaction(() => {
    database.db
      .prepare(
        `UPDATE chat_episode_clusters
         SET curation_status = 'merged',
             canonical_qa_id = ?,
             updated_at = datetime('now')
         WHERE id = ?`,
      )
      .run(targetQaId, clusterId);

    const updVar = database.db
      .prepare(
        `UPDATE chat_cluster_variants
         SET canonical_qa_id = ?
         WHERE cluster_id = ?`,
      )
      .run(targetQaId, clusterId);
    linkedVariants = Number(updVar.changes ?? 0);

    const countRow = database.db
      .prepare(`SELECT COUNT(*) AS cnt FROM chat_cluster_variants WHERE canonical_qa_id = ?`)
      .get(targetQaId) as { cnt: number };
    totalVariantCount = Number(countRow?.cnt ?? 0);

    const variantModels = database.db
      .prepare(
        `SELECT DISTINCT source_model FROM chat_cluster_variants
         WHERE canonical_qa_id = ? AND source_model IS NOT NULL AND source_model != ''`,
      )
      .all(targetQaId) as Array<{ source_model: string }>;

    const existingModels = safeJsonParse<string[]>(qaRow.source_models_json, []);
    const mergedModels = Array.from(
      new Set([...existingModels, ...variantModels.map((m) => m.source_model.trim()).filter(Boolean)]),
    );

    database.db
      .prepare(
        `UPDATE qa_threads
         SET variant_count = ?,
             source_models_json = ?,
             updated_at = datetime('now')
         WHERE id = ?`,
      )
      .run(totalVariantCount, JSON.stringify(mergedModels), targetQaId);
  })();

  return {
    clusterId,
    targetQaId,
    linkedVariants,
    totalVariantCount,
  };
}

/**
 * Lists chat episode clusters with optional status/dialect filters and sorting.
 */
export function listChatClusters(
  database: LibraryDatabase,
  filter: ListClustersFilter = {},
): { clusters: ChatClusterRecord[]; total: number; limit: number; offset: number } {
  const limit = Math.max(1, Math.min(200, Math.floor(filter.limit ?? 50)));
  const offset = Math.max(0, Math.floor(filter.offset ?? 0));

  const conditions: string[] = [];
  const params: unknown[] = [];

  if (filter.status) {
    conditions.push(`curation_status = ?`);
    params.push(filter.status);
  }
  if (filter.dialect) {
    conditions.push(`LOWER(COALESCE(dialect, '')) = LOWER(?)`);
    params.push(filter.dialect.trim());
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const orderClause =
    filter.sort === "abandon_rate"
      ? `ORDER BY abandon_rate DESC, episode_count DESC, updated_at DESC`
      : filter.sort === "recent"
        ? `ORDER BY updated_at DESC, created_at DESC`
        : `ORDER BY episode_count DESC, abandon_rate DESC, updated_at DESC`;

  const countRow = database.db
    .prepare(`SELECT COUNT(*) AS cnt FROM chat_episode_clusters ${whereClause}`)
    .get(...params) as { cnt: number };
  const total = Number(countRow?.cnt ?? 0);

  const rows = database.db
    .prepare(
      `SELECT * FROM chat_episode_clusters
       ${whereClause}
       ${orderClause}
       LIMIT ? OFFSET ?`,
    )
    .all(...params, limit, offset) as RawClusterRow[];

  return {
    clusters: rows.map(mapClusterRow),
    total,
    limit,
    offset,
  };
}

/**
 * Returns a single cluster, its scrubbed variants, and variants grouped by outcome.
 */
export function getChatClusterDetail(database: LibraryDatabase, clusterId: string): ClusterDetailResult | null {
  const clusterRow = database.db.prepare(`SELECT * FROM chat_episode_clusters WHERE id = ?`).get(clusterId) as
    RawClusterRow | undefined;

  if (!clusterRow) return null;

  const variantRows = database.db
    .prepare(`SELECT * FROM chat_cluster_variants WHERE cluster_id = ? ORDER BY id ASC`)
    .all(clusterId) as RawVariantRow[];

  const variants = variantRows.map(mapVariantRow);
  const variantsByOutcome: Record<string, ChatClusterVariantRecord[]> = {};
  for (const variant of variants) {
    const key = variant.outcome || "unknown";
    if (!variantsByOutcome[key]) {
      variantsByOutcome[key] = [];
    }
    variantsByOutcome[key]!.push(variant);
  }

  return {
    cluster: mapClusterRow(clusterRow),
    variants,
    variantsByOutcome,
  };
}

/**
 * Marks a cluster as `'dismissed'`.
 */
export function dismissChatCluster(database: LibraryDatabase, clusterId: string): ChatClusterRecord {
  const existing = database.db.prepare(`SELECT id FROM chat_episode_clusters WHERE id = ?`).get(clusterId) as
    { id: string } | undefined;
  if (!existing) {
    throw new CurationNotFoundError(`Cluster '${clusterId}' not found`);
  }

  database.db
    .prepare(
      `UPDATE chat_episode_clusters
       SET curation_status = 'dismissed', updated_at = datetime('now')
       WHERE id = ?`,
    )
    .run(clusterId);

  const updated = database.db
    .prepare(`SELECT * FROM chat_episode_clusters WHERE id = ?`)
    .get(clusterId) as RawClusterRow;
  return mapClusterRow(updated);
}

function defaultEntryFileForDialect(dialect: string): string {
  switch (dialect.toLowerCase()) {
    case "spice":
      return "circuit.cir";
    case "scad":
    case "openscad":
      return "part.scad";
    case "sysml2":
      return "system.sysml";
    case "verilog":
    case "systemverilog":
      return "module.sv";
    default:
      return "Model.mo";
  }
}

/**
 * Generates a draft `@modelscript/rlvr-core`-compatible task specification
 * from a high-abandonment chat episode cluster.
 */
export function promoteClusterToRlvrDraft(
  database: LibraryDatabase,
  clusterId: string,
): {
  clusterId: string;
  isHighAbandonment: boolean;
  abandonRate: number;
  episodeCount: number;
  draftSpec: RlvrCoreTaskDraft;
} {
  const detail = getChatClusterDetail(database, clusterId);
  if (!detail) {
    throw new CurationNotFoundError(`Cluster '${clusterId}' not found`);
  }

  const { cluster, variants } = detail;
  const dialect = (cluster.dialect || "modelica").trim().toLowerCase() || "modelica";
  const draftQa = cluster.draftQa;
  const entryFile = defaultEntryFileForDialect(dialect);
  const modelName = cluster.primarySymbol || "RefineryTaskModel";

  const starterContent =
    draftQa?.mreCode ||
    extractFirstCodeBlock(variants[0]?.redactedPrompt ?? "") ||
    `// Reconstructed from chat cluster ${cluster.id}\n// Prompt: ${(variants[0]?.redactedPrompt ?? "").slice(0, 300)}\n`;

  const title =
    draftQa?.title || `[${dialect.toUpperCase()}] Repair ${cluster.primaryErrorCode ?? "failure"} on ${modelName}`;

  const prompt =
    draftQa?.questionMd ||
    variants[0]?.redactedPrompt ||
    `Fix the ${dialect} engineering issue (${cluster.primaryErrorCode ?? "failure"}) in ${modelName}.`;

  const requiredSymbols = cluster.primarySymbol ? [cluster.primarySymbol] : [];

  const draftSpec: RlvrCoreTaskDraft = {
    schemaVersion: "1.0.0",
    id: `rlvr-cluster-${cluster.id}`,
    family: `chat-refinery-${dialect}`,
    version: "0.1.0",
    title,
    description: `Draft RLVR task synthesized from chat cluster ${cluster.id} (episodes=${cluster.episodeCount}, abandonRate=${cluster.abandonRate}).`,
    dialect,
    seed: 1,
    entryFile,
    modelName,
    parameters: {},
    publicFiles: [
      {
        path: entryFile,
        content: starterContent,
        description: "Editable starter artifact extracted from failing public opt-in chat episodes.",
        editable: true,
      },
    ],
    hiddenFiles: [],
    prompt,
    rubric: {
      schemaVersion: "1.0.0",
      passThreshold: 1.0,
      requireNoRewardHacking: true,
      gates: [
        {
          id: "syntax",
          kind: "syntax",
          weight: 0.5,
          required: true,
          config: {
            dialect,
            modelName,
          },
        },
        {
          id: "reward_hacking",
          kind: "reward_hacking",
          weight: 0.5,
          required: true,
          config: {
            dialect,
            requiredSymbols,
            minTokenCount: 8,
          },
        },
      ],
    },
    limits: {
      fuelBudget: 200_000,
      memoryLimitBytes: 16 * 1024 * 1024,
      timeoutMs: 2_500,
      maxSteps: 10,
    },
    metadata: {
      clusterId: cluster.id,
      episodeCount: cluster.episodeCount,
      passRate: cluster.passRate,
      abandonRate: cluster.abandonRate,
      primaryErrorCode: cluster.primaryErrorCode,
      primarySymbol: cluster.primarySymbol,
      pitfalls: draftQa?.pitfalls ?? [],
      sourceModels: draftQa?.sourceModels ?? [],
    },
  };

  return {
    clusterId: cluster.id,
    isHighAbandonment: cluster.abandonRate >= 0.5,
    abandonRate: cluster.abandonRate,
    episodeCount: cluster.episodeCount,
    draftSpec,
  };
}
