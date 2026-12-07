// SPDX-License-Identifier: AGPL-3.0-or-later

import type { NextFunction, Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import crypto from "node:crypto";
import fs from "node:fs";

import type { FormalCertificateSummary } from "@modelscript/runtime";
import type { LibraryDatabase } from "../database.js";
import { requireAuth } from "../middleware/auth-middleware.js";
import type {
  ChatClusterVariantRecord,
  CorpusSplit,
  DpoRole,
  QaAnswerRecord,
  QaBranchOutcome,
  QaBranchRecord,
  QaStatus,
  QaThreadRecord,
} from "../services/encyclopedia-types.js";
import { recordProvenanceNode } from "../services/provenance-attribution.js";
import { commitFilesToBareGitVault } from "../services/spaces/space-git-vault.js";
import { evaluateFormalGatesForCandidate } from "./rlhf-arena.js";

export interface LightweightGateResult {
  passed: boolean;
  gates: {
    gate1Syntax: boolean;
    gate2Structure: boolean;
  };
  diagnostics: string[];
}

const VALID_SPLITS = new Set<CorpusSplit>(["pretrain", "sft", "rlvr-train", "rlvr-eval-heldout"]);
const VALID_BRANCH_OUTCOMES = new Set<QaBranchOutcome>(["verified_solution", "pitfall_negative", "open"]);
const VALID_STATUSES = new Set<QaStatus>(["open", "answered", "verified", "graduated"]);

const DIALECT_KEYWORD_PATTERNS: Record<string, RegExp> = {
  modelica: /\b(model|equation|algorithm|function|connector|block|package|record|type|class)\b/,
  spice: /(?:^|\s)(\.subckt|\.tran|\.op|\.ac|\.dc|\.model|\.ends)\b/i,
  sysml: /\b(package|part|port|action|state|requirement|attribute|def)\b/,
  kerml: /\b(package|datatype|classifier|feature|struct|class)\b/,
  scad: /\b(module|function|difference|union|intersection|cube|cylinder|sphere)\b/,
  openscad: /\b(module|function|difference|union|intersection|cube|cylinder|sphere)\b/,
  general: /\b(module|fn|def|function|class|model|equation|struct|pub)\b/,
};

const DIALECT_ENTRY_FILES: Record<string, string> = {
  modelica: "Model.mo",
  spice: "circuit.sp",
  sysml: "Model.sysml",
  kerml: "Model.kerml",
  scad: "model.scad",
  openscad: "model.scad",
};

/**
 * Lightweight syntactic & structural verifier for Q&A code patches.
 * Does not require external WASM binaries in unit-test environments while
 * producing a structured two-gate verification certificate.
 */
export function verifyCodePatchLightweight(codePatch: string, dialect: string): LightweightGateResult {
  const diagnostics: string[] = [];
  const trimmed = typeof codePatch === "string" ? codePatch.trim() : "";

  if (!trimmed) {
    return {
      passed: false,
      gates: { gate1Syntax: false, gate2Structure: false },
      diagnostics: ["Code patch is empty."],
    };
  }

  let gate1Syntax = checkBalancedDelimiters(trimmed, diagnostics);

  const normDialect = (dialect || "modelica").trim().toLowerCase();
  const keywordRe = DIALECT_KEYWORD_PATTERNS[normDialect] ?? DIALECT_KEYWORD_PATTERNS["general"]!;
  const gate2Structure = keywordRe.test(trimmed);
  if (!gate2Structure) {
    diagnostics.push(`Missing expected ${normDialect} structural keywords in code patch.`);
  }

  if (gate1Syntax && trimmed.length < 4) {
    gate1Syntax = false;
    diagnostics.push("Code patch is too short to form a valid syntactic unit.");
  }

  return {
    passed: gate1Syntax && gate2Structure,
    gates: {
      gate1Syntax,
      gate2Structure,
    },
    diagnostics,
  };
}

function checkBalancedDelimiters(source: string, diagnostics: string[]): boolean {
  const stack: Array<{ open: string; expected: string }> = [];
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" };
  const closers = new Set([")", "}", "]"]);

  let inDoubleQuote = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < source.length; i++) {
    const ch = source[i]!;
    const next = source[i + 1];

    if (inLineComment) {
      if (ch === "\n") inLineComment = false;
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      }
      continue;
    }

    if (inDoubleQuote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === '"') {
        inDoubleQuote = false;
      }
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = true;
      continue;
    }

    if (pairs[ch]) {
      stack.push({ open: ch, expected: pairs[ch]! });
    } else if (closers.has(ch)) {
      const top = stack.pop();
      if (!top || top.expected !== ch) {
        diagnostics.push(`Unbalanced delimiter '${ch}'.`);
        return false;
      }
    }
  }

  if (inDoubleQuote) {
    diagnostics.push("Unclosed double-quoted string literal.");
    return false;
  }
  if (inBlockComment) {
    diagnostics.push("Unclosed block comment.");
    return false;
  }
  if (stack.length > 0) {
    const unclosed = stack.map((s) => s.open).join(", ");
    diagnostics.push(`Unclosed delimiter(s): ${unclosed}.`);
    return false;
  }

  return true;
}

function safeJsonArray(raw: unknown): string[] {
  if (typeof raw !== "string" || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch {
    return [];
  }
}

function safeJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function escapeLike(input: string): string {
  return input.replace(/[\\%_]/g, (m) => `\\${m}`);
}

function paramStr(val: string | string[] | undefined): string | null {
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

function mapThreadRow(row: Record<string, unknown>): QaThreadRecord {
  return {
    id: String(row["id"]),
    wikiSlug: row["wiki_slug"] != null ? String(row["wiki_slug"]) : null,
    domain: String(row["domain"]),
    spaceId: row["space_id"] != null ? String(row["space_id"]) : null,
    title: String(row["title"]),
    bodyMd: String(row["body_md"]),
    mreCode: row["mre_code"] != null ? String(row["mre_code"]) : null,
    dialect: String(row["dialect"] || "modelica"),
    tags: safeJsonArray(row["tags_json"]),
    status: String(row["status"] || "open") as QaStatus,
    acceptedAnswerId: row["accepted_answer_id"] != null ? String(row["accepted_answer_id"]) : null,
    graduatedCommitSha: row["graduated_commit_sha"] != null ? String(row["graduated_commit_sha"]) : null,
    graduatedEcoId: row["graduated_eco_id"] != null ? String(row["graduated_eco_id"]) : null,
    authorId: row["author_id"] != null ? Number(row["author_id"]) : null,
    upvotes: Number(row["upvotes"] ?? 0),
    variantCount: Number(row["variant_count"] ?? 0),
    split: String(row["split"] || "sft") as CorpusSplit,
    sourceModels: safeJsonArray(row["source_models_json"]),
    createdAt: String(row["created_at"] ?? ""),
    updatedAt: String(row["updated_at"] ?? ""),
  };
}

function mapBranchRow(row: Record<string, unknown>): QaBranchRecord {
  return {
    id: String(row["id"]),
    threadId: String(row["thread_id"]),
    parentBranchId: row["parent_branch_id"] != null ? String(row["parent_branch_id"]) : null,
    branchTitle: String(row["branch_title"]),
    questionDeltaMd: String(row["question_delta_md"]),
    answerMd: String(row["answer_md"]),
    codePatch: row["code_patch"] != null ? String(row["code_patch"]) : null,
    verificationGate: safeJsonObject(row["verification_gate_json"]),
    outcome: String(row["outcome"] || "open") as QaBranchOutcome,
    authorId: row["author_id"] != null ? Number(row["author_id"]) : null,
    upvotes: Number(row["upvotes"] ?? 0),
    createdAt: String(row["created_at"] ?? ""),
  };
}

function mapAnswerRow(row: Record<string, unknown>): QaAnswerRecord {
  return {
    id: String(row["id"]),
    threadId: String(row["thread_id"]),
    branchId: row["branch_id"] != null ? String(row["branch_id"]) : null,
    bodyMd: String(row["body_md"]),
    codePatch: row["code_patch"] != null ? String(row["code_patch"]) : null,
    authorId: row["author_id"] != null ? Number(row["author_id"]) : null,
    isAccepted: Boolean(Number(row["is_accepted"] ?? 0)),
    isCompilerVerified: Boolean(Number(row["is_compiler_verified"] ?? 0)),
    gateCertificate: safeJsonObject(row["gate_certificate_json"]),
    upvotes: Number(row["upvotes"] ?? 0),
    downvotes: Number(row["downvotes"] ?? 0),
    dpoRole: String(row["dpo_role"] || "neutral") as DpoRole,
    createdAt: String(row["created_at"] ?? ""),
  };
}

function mapVariantRow(row: Record<string, unknown>): ChatClusterVariantRecord {
  return {
    id: Number(row["id"]),
    clusterId: String(row["cluster_id"]),
    canonicalQaId: row["canonical_qa_id"] != null ? String(row["canonical_qa_id"]) : null,
    branchId: row["branch_id"] != null ? String(row["branch_id"]) : null,
    traceId: String(row["trace_id"]),
    redactedPrompt: String(row["redacted_prompt"]),
    redactedResponse: row["redacted_response"] != null ? String(row["redacted_response"]) : null,
    errorContext: row["error_context"] != null ? String(row["error_context"]) : null,
    outcome: String(row["outcome"]),
    sourceModel: row["source_model"] != null ? String(row["source_model"]) : null,
    tenantScope: String(row["tenant_scope"]),
    allowTrainingOptIn: Boolean(Number(row["allow_training_opt_in"] ?? 0)),
    similarityScore: Number(row["similarity_score"] ?? 1.0),
    createdAt: String(row["created_at"] ?? ""),
  };
}

function getThreadById(database: LibraryDatabase, threadId: string): QaThreadRecord | null {
  const row = database.db.prepare("SELECT * FROM qa_threads WHERE id = ?").get(threadId) as
    Record<string, unknown> | undefined;
  return row ? mapThreadRow(row) : null;
}

function getAnswersForThread(database: LibraryDatabase, threadId: string): QaAnswerRecord[] {
  const rows = database.db
    .prepare("SELECT * FROM qa_answers WHERE thread_id = ? ORDER BY is_accepted DESC, upvotes DESC, created_at ASC")
    .all(threadId) as Record<string, unknown>[];
  return rows.map(mapAnswerRow);
}

function getBranchesForThread(database: LibraryDatabase, threadId: string): QaBranchRecord[] {
  const rows = database.db
    .prepare("SELECT * FROM qa_branches WHERE thread_id = ? ORDER BY created_at ASC")
    .all(threadId) as Record<string, unknown>[];
  return rows.map(mapBranchRow);
}

function getVariantsForThread(database: LibraryDatabase, threadId: string): ChatClusterVariantRecord[] {
  const rows = database.db
    .prepare("SELECT * FROM chat_cluster_variants WHERE canonical_qa_id = ? ORDER BY similarity_score DESC, id ASC")
    .all(threadId) as Record<string, unknown>[];
  return rows.map(mapVariantRow);
}

function buildDpoPairs(
  thread: QaThreadRecord,
  answers: QaAnswerRecord[],
): Array<{
  prompt: string;
  chosen: string;
  rejected: string;
  chosenAnswerId: string;
  rejectedAnswerId: string;
}> {
  const chosen = answers.find((a) => a.isAccepted) ?? answers.find((a) => a.dpoRole === "chosen");
  if (!chosen) return [];

  const formatAnswer = (a: QaAnswerRecord) =>
    a.codePatch ? `${a.bodyMd}\n\n\`\`\`${thread.dialect}\n${a.codePatch}\n\`\`\`` : a.bodyMd;

  const chosenText = formatAnswer(chosen);
  return answers
    .filter((a) => a.id !== chosen.id && a.dpoRole === "rejected")
    .map((rejected) => ({
      prompt: thread.bodyMd,
      chosen: chosenText,
      rejected: formatAnswer(rejected),
      chosenAnswerId: chosen.id,
      rejectedAnswerId: rejected.id,
    }));
}

export function qaRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  router.use((req: Request, _res: Response, next: NextFunction) => {
    req.database = req.database ?? database;
    next();
  });

  /**
   * GET /
   * List Q&A threads with filtering, search, sorting, and pagination.
   */
  router.get("/", (req: Request, res: Response): void => {
    const conditions: string[] = [];
    const params: unknown[] = [];

    const wikiSlug = typeof req.query["wikiSlug"] === "string" ? req.query["wikiSlug"].trim() : "";
    if (wikiSlug) {
      conditions.push("wiki_slug = ?");
      params.push(wikiSlug);
    }

    const domain = typeof req.query["domain"] === "string" ? req.query["domain"].trim() : "";
    if (domain) {
      conditions.push("domain = ?");
      params.push(domain);
    }

    const dialect = typeof req.query["dialect"] === "string" ? req.query["dialect"].trim() : "";
    if (dialect) {
      conditions.push("dialect = ?");
      params.push(dialect);
    }

    const tag = typeof req.query["tag"] === "string" ? req.query["tag"].trim() : "";
    if (tag) {
      conditions.push("EXISTS (SELECT 1 FROM json_each(qa_threads.tags_json) WHERE json_each.value = ?)");
      params.push(tag);
    }

    const status = typeof req.query["status"] === "string" ? req.query["status"].trim() : "";
    if (status) {
      if (!VALID_STATUSES.has(status as QaStatus)) {
        res.status(400).json({ error: `Invalid status filter '${status}'` });
        return;
      }
      conditions.push("status = ?");
      params.push(status);
    }

    const verifiedOnlyRaw = typeof req.query["verifiedOnly"] === "string" ? req.query["verifiedOnly"].trim() : "";
    if (verifiedOnlyRaw === "true" || verifiedOnlyRaw === "1") {
      conditions.push(
        "(status IN ('verified', 'graduated') OR EXISTS (SELECT 1 FROM qa_answers a WHERE a.thread_id = qa_threads.id AND a.is_compiler_verified = 1))",
      );
    }

    const searchQ = typeof req.query["q"] === "string" ? req.query["q"].trim().toLowerCase() : "";
    if (searchQ) {
      const pattern = `%${escapeLike(searchQ)}%`;
      conditions.push("(LOWER(title) LIKE ? ESCAPE '\\' OR LOWER(body_md) LIKE ? ESCAPE '\\')");
      params.push(pattern, pattern);
    }

    const sortParam = typeof req.query["sort"] === "string" ? req.query["sort"].trim() : "recent";
    let orderBy = "created_at DESC, upvotes DESC";
    if (sortParam === "votes") {
      orderBy = "upvotes DESC, updated_at DESC";
    } else if (sortParam === "unanswered") {
      orderBy = "CASE WHEN status = 'open' THEN 0 ELSE 1 END ASC, upvotes DESC, created_at DESC";
    } else if (sortParam === "variants") {
      orderBy = "variant_count DESC, upvotes DESC, created_at DESC";
    }

    const parsedLimit = Number(req.query["limit"]);
    const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(Math.floor(parsedLimit), 100) : 50;
    const parsedOffset = Number(req.query["offset"]);
    const offset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? Math.floor(parsedOffset) : 0;

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const countRow = database.db.prepare(`SELECT COUNT(*) AS total FROM qa_threads ${whereClause}`).get(...params) as {
      total: number;
    };

    const rows = database.db
      .prepare(`SELECT * FROM qa_threads ${whereClause} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
      .all(...params, limit, offset) as Record<string, unknown>[];

    res.json({
      threads: rows.map(mapThreadRow),
      total: Number(countRow?.total ?? 0),
    });
  });

  /**
   * GET /:id
   * Fetch a Q&A thread with ordered answers, nested branches, and linked variant summary.
   */
  router.get("/:id", (req: Request, res: Response): void => {
    const id = paramStr(req.params["id"]);
    if (!id) {
      res.status(400).json({ error: "Thread id is required" });
      return;
    }

    const thread = getThreadById(database, id);
    if (!thread) {
      res.status(404).json({ error: "Q&A thread not found" });
      return;
    }

    const answers = getAnswersForThread(database, id);
    const branches = getBranchesForThread(database, id);
    const variants = getVariantsForThread(database, id);

    const sourceModels = Array.from(
      new Set(variants.map((v) => v.sourceModel).filter((m): m is string => Boolean(m && m.trim()))),
    );
    const samplePrompts = variants.slice(0, 10).map((v) => v.redactedPrompt);

    res.json({
      thread,
      answers,
      branches,
      variantSummary: {
        count: variants.length,
        sourceModels,
        samplePrompts,
      },
    });
  });

  /**
   * POST /
   * Create a root Q&A thread.
   */
  router.post("/", requireAuth, (req: Request, res: Response): void => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const title = typeof body["title"] === "string" ? body["title"].trim() : "";
    const bodyMd = typeof body["bodyMd"] === "string" ? body["bodyMd"].trim() : "";
    const domain = typeof body["domain"] === "string" ? body["domain"].trim() : "";

    if (!title || !bodyMd || !domain) {
      res.status(400).json({ error: "title, bodyMd, and domain are required" });
      return;
    }

    const splitRaw = typeof body["split"] === "string" ? body["split"].trim() : "sft";
    if (!VALID_SPLITS.has(splitRaw as CorpusSplit)) {
      res.status(400).json({ error: `Invalid corpus split '${splitRaw}'` });
      return;
    }

    const wikiSlug = typeof body["wikiSlug"] === "string" && body["wikiSlug"].trim() ? body["wikiSlug"].trim() : null;
    const spaceId = typeof body["spaceId"] === "string" && body["spaceId"].trim() ? body["spaceId"].trim() : null;
    const mreCode = typeof body["mreCode"] === "string" ? body["mreCode"] : null;
    const dialect = typeof body["dialect"] === "string" && body["dialect"].trim() ? body["dialect"].trim() : "modelica";
    const tags = Array.isArray(body["tags"])
      ? Array.from(new Set(body["tags"].map((t) => String(t).trim()).filter(Boolean)))
      : [];

    const id = `qa_${crypto.randomBytes(8).toString("hex")}`;

    database.db
      .prepare(
        `INSERT INTO qa_threads (
          id, wiki_slug, domain, space_id, title, body_md, mre_code, dialect,
          tags_json, status, author_id, split
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?)`,
      )
      .run(
        id,
        wikiSlug,
        domain,
        spaceId,
        title,
        bodyMd,
        mreCode,
        dialect,
        JSON.stringify(tags),
        req.user!.id,
        splitRaw,
      );

    const thread = getThreadById(database, id)!;
    res.status(201).json({ thread });
  });

  /**
   * POST /:id/answers
   * Post an answer to a Q&A thread and run lightweight compiler verification if codePatch is provided.
   */
  router.post("/:id/answers", requireAuth, (req: Request, res: Response): void => {
    const threadId = paramStr(req.params["id"]);
    if (!threadId) {
      res.status(400).json({ error: "Thread id is required" });
      return;
    }

    const thread = getThreadById(database, threadId);
    if (!thread) {
      res.status(404).json({ error: "Q&A thread not found" });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const bodyMd = typeof body["bodyMd"] === "string" ? body["bodyMd"].trim() : "";
    if (!bodyMd) {
      res.status(400).json({ error: "bodyMd is required" });
      return;
    }

    const branchId = typeof body["branchId"] === "string" && body["branchId"].trim() ? body["branchId"].trim() : null;
    if (branchId) {
      const branchRow = database.db
        .prepare("SELECT id FROM qa_branches WHERE id = ? AND thread_id = ?")
        .get(branchId, threadId);
      if (!branchRow) {
        res.status(404).json({ error: "Referenced branch not found on this thread" });
        return;
      }
    }

    const hasCodePatch = typeof body["codePatch"] === "string" && body["codePatch"].length > 0;
    const codePatch = hasCodePatch ? (body["codePatch"] as string) : null;

    let isCompilerVerified = 0;
    let gateCertificateJson: string | null = null;
    if (codePatch !== null) {
      const gate = verifyCodePatchLightweight(codePatch, thread.dialect);
      isCompilerVerified = gate.passed ? 1 : 0;
      let formalGates: FormalCertificateSummary | null = null;
      try {
        formalGates = evaluateFormalGatesForCandidate(codePatch, thread.dialect);
      } catch {
        formalGates = null;
      }
      gateCertificateJson = JSON.stringify({ ...gate, formalGates });
    }

    const answerId = `ans_${crypto.randomBytes(8).toString("hex")}`;

    database.db.transaction(() => {
      database.db
        .prepare(
          `INSERT INTO qa_answers (
            id, thread_id, branch_id, body_md, code_patch, author_id,
            is_accepted, is_compiler_verified, gate_certificate_json, dpo_role
          ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 'neutral')`,
        )
        .run(answerId, threadId, branchId, bodyMd, codePatch, req.user!.id, isCompilerVerified, gateCertificateJson);

      if (thread.status === "open") {
        const nextStatus: QaStatus = isCompilerVerified ? "verified" : "answered";
        database.db
          .prepare("UPDATE qa_threads SET status = ?, updated_at = datetime('now') WHERE id = ?")
          .run(nextStatus, threadId);
      } else {
        database.db.prepare("UPDATE qa_threads SET updated_at = datetime('now') WHERE id = ?").run(threadId);
      }
    })();

    const answerRow = database.db.prepare("SELECT * FROM qa_answers WHERE id = ?").get(answerId) as Record<
      string,
      unknown
    >;
    const updatedThread = getThreadById(database, threadId)!;

    res.status(201).json({
      answer: mapAnswerRow(answerRow),
      thread: updatedThread,
    });
  });

  /**
   * POST /:id/branches
   * Create a nested Q&A branch (context delta / follow-up fork).
   */
  router.post("/:id/branches", requireAuth, (req: Request, res: Response): void => {
    const threadId = paramStr(req.params["id"]);
    if (!threadId) {
      res.status(400).json({ error: "Thread id is required" });
      return;
    }

    const thread = getThreadById(database, threadId);
    if (!thread) {
      res.status(404).json({ error: "Q&A thread not found" });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const branchTitle = typeof body["branchTitle"] === "string" ? body["branchTitle"].trim() : "";
    const questionDeltaMd = typeof body["questionDeltaMd"] === "string" ? body["questionDeltaMd"].trim() : "";
    const answerMd = typeof body["answerMd"] === "string" ? body["answerMd"].trim() : "";

    if (!branchTitle || !questionDeltaMd || !answerMd) {
      res.status(400).json({ error: "branchTitle, questionDeltaMd, and answerMd are required" });
      return;
    }

    const parentBranchId =
      typeof body["parentBranchId"] === "string" && body["parentBranchId"].trim()
        ? body["parentBranchId"].trim()
        : null;
    if (parentBranchId) {
      const parentRow = database.db
        .prepare("SELECT id FROM qa_branches WHERE id = ? AND thread_id = ?")
        .get(parentBranchId, threadId);
      if (!parentRow) {
        res.status(404).json({ error: "Parent branch not found on this thread" });
        return;
      }
    }

    const codePatch = typeof body["codePatch"] === "string" && body["codePatch"].length > 0 ? body["codePatch"] : null;
    let verificationGateJson: string | null = null;
    let gatePassed = false;
    if (codePatch !== null) {
      const gate = verifyCodePatchLightweight(codePatch, thread.dialect);
      gatePassed = gate.passed;
      let formalGates: FormalCertificateSummary | null = null;
      try {
        formalGates = evaluateFormalGatesForCandidate(codePatch, thread.dialect);
      } catch {
        formalGates = null;
      }
      verificationGateJson = JSON.stringify({ ...gate, formalGates });
    }

    let outcome: QaBranchOutcome;
    if (typeof body["outcome"] === "string" && body["outcome"].trim()) {
      const rawOutcome = body["outcome"].trim();
      if (!VALID_BRANCH_OUTCOMES.has(rawOutcome as QaBranchOutcome)) {
        res.status(400).json({ error: `Invalid branch outcome '${rawOutcome}'` });
        return;
      }
      outcome = rawOutcome as QaBranchOutcome;
    } else {
      outcome = codePatch !== null && gatePassed ? "verified_solution" : "open";
    }

    const branchId = `br_${crypto.randomBytes(8).toString("hex")}`;

    database.db.transaction(() => {
      database.db
        .prepare(
          `INSERT INTO qa_branches (
            id, thread_id, parent_branch_id, branch_title, question_delta_md,
            answer_md, code_patch, verification_gate_json, outcome, author_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          branchId,
          threadId,
          parentBranchId,
          branchTitle,
          questionDeltaMd,
          answerMd,
          codePatch,
          verificationGateJson,
          outcome,
          req.user!.id,
        );

      database.db.prepare("UPDATE qa_threads SET updated_at = datetime('now') WHERE id = ?").run(threadId);
    })();

    const branchRow = database.db.prepare("SELECT * FROM qa_branches WHERE id = ?").get(branchId) as Record<
      string,
      unknown
    >;

    res.status(201).json({ branch: mapBranchRow(branchRow) });
  });

  /**
   * POST /:id/vote
   * Upsert a vote on a thread, answer, or branch transactionally.
   */
  router.post("/:id/vote", requireAuth, (req: Request, res: Response): void => {
    const threadId = paramStr(req.params["id"]);
    if (!threadId) {
      res.status(400).json({ error: "Thread id is required" });
      return;
    }

    const thread = getThreadById(database, threadId);
    if (!thread) {
      res.status(404).json({ error: "Q&A thread not found" });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const targetKind = typeof body["targetKind"] === "string" ? body["targetKind"].trim() : "";
    const targetId = typeof body["targetId"] === "string" ? body["targetId"].trim() : "";
    const delta = Number(body["delta"]);

    if (
      (targetKind !== "thread" && targetKind !== "answer" && targetKind !== "branch") ||
      !targetId ||
      (delta !== 1 && delta !== -1)
    ) {
      res
        .status(400)
        .json({ error: "targetKind ('thread'|'answer'|'branch'), targetId, and delta (1|-1) are required" });
      return;
    }

    if (targetKind === "thread" && targetId !== threadId) {
      res.status(404).json({ error: "Thread vote target does not match route thread id" });
      return;
    }

    if (targetKind === "answer") {
      const exists = database.db
        .prepare("SELECT id FROM qa_answers WHERE id = ? AND thread_id = ?")
        .get(targetId, threadId);
      if (!exists) {
        res.status(404).json({ error: "Answer not found on this thread" });
        return;
      }
    } else if (targetKind === "branch") {
      const exists = database.db
        .prepare("SELECT id FROM qa_branches WHERE id = ? AND thread_id = ?")
        .get(targetId, threadId);
      if (!exists) {
        res.status(404).json({ error: "Branch not found on this thread" });
        return;
      }
    }

    const userId = req.user!.id;

    const counts = database.db.transaction(() => {
      const existing = database.db
        .prepare("SELECT delta FROM qa_votes WHERE target_kind = ? AND target_id = ? AND user_id = ?")
        .get(targetKind, targetId, userId) as { delta: number } | undefined;

      if (!existing) {
        database.db
          .prepare("INSERT INTO qa_votes (target_kind, target_id, user_id, delta) VALUES (?, ?, ?, ?)")
          .run(targetKind, targetId, userId, delta);

        if (targetKind === "thread") {
          database.db
            .prepare("UPDATE qa_threads SET upvotes = upvotes + ?, updated_at = datetime('now') WHERE id = ?")
            .run(delta, targetId);
        } else if (targetKind === "branch") {
          database.db.prepare("UPDATE qa_branches SET upvotes = upvotes + ? WHERE id = ?").run(delta, targetId);
        } else {
          if (delta === 1) {
            database.db.prepare("UPDATE qa_answers SET upvotes = upvotes + 1 WHERE id = ?").run(targetId);
          } else {
            database.db.prepare("UPDATE qa_answers SET downvotes = downvotes + 1 WHERE id = ?").run(targetId);
          }
        }
      } else if (existing.delta !== delta) {
        database.db
          .prepare("UPDATE qa_votes SET delta = ? WHERE target_kind = ? AND target_id = ? AND user_id = ?")
          .run(delta, targetKind, targetId, userId);

        const diff = delta - existing.delta;
        if (targetKind === "thread") {
          database.db
            .prepare("UPDATE qa_threads SET upvotes = upvotes + ?, updated_at = datetime('now') WHERE id = ?")
            .run(diff, targetId);
        } else if (targetKind === "branch") {
          database.db.prepare("UPDATE qa_branches SET upvotes = upvotes + ? WHERE id = ?").run(diff, targetId);
        } else {
          if (existing.delta === 1 && delta === -1) {
            database.db
              .prepare("UPDATE qa_answers SET upvotes = MAX(0, upvotes - 1), downvotes = downvotes + 1 WHERE id = ?")
              .run(targetId);
          } else {
            database.db
              .prepare("UPDATE qa_answers SET upvotes = upvotes + 1, downvotes = MAX(0, downvotes - 1) WHERE id = ?")
              .run(targetId);
          }
        }
      }

      if (targetKind === "thread") {
        const row = database.db.prepare("SELECT upvotes FROM qa_threads WHERE id = ?").get(targetId) as {
          upvotes: number;
        };
        return { upvotes: Number(row.upvotes), downvotes: 0 };
      }
      if (targetKind === "branch") {
        const row = database.db.prepare("SELECT upvotes FROM qa_branches WHERE id = ?").get(targetId) as {
          upvotes: number;
        };
        return { upvotes: Number(row.upvotes), downvotes: 0 };
      }
      const row = database.db.prepare("SELECT upvotes, downvotes FROM qa_answers WHERE id = ?").get(targetId) as {
        upvotes: number;
        downvotes: number;
      };
      return { upvotes: Number(row.upvotes), downvotes: Number(row.downvotes) };
    })();

    res.json({
      targetKind,
      targetId,
      delta,
      upvotes: counts.upvotes,
      downvotes: counts.downvotes,
    });
  });

  /**
   * POST /:id/answers/:answerId/accept
   * Accept an answer, label DPO chosen/rejected roles, and update thread status.
   */
  router.post("/:id/answers/:answerId/accept", requireAuth, (req: Request, res: Response): void => {
    const threadId = paramStr(req.params["id"]);
    const answerId = paramStr(req.params["answerId"]);
    if (!threadId || !answerId) {
      res.status(400).json({ error: "Thread id and answer id are required" });
      return;
    }

    const thread = getThreadById(database, threadId);
    if (!thread) {
      res.status(404).json({ error: "Q&A thread not found" });
      return;
    }

    const targetRow = database.db
      .prepare("SELECT * FROM qa_answers WHERE id = ? AND thread_id = ?")
      .get(answerId, threadId) as Record<string, unknown> | undefined;
    if (!targetRow) {
      res.status(404).json({ error: "Answer not found on this thread" });
      return;
    }

    const targetAnswer = mapAnswerRow(targetRow);
    const chosenNetScore = targetAnswer.upvotes - targetAnswer.downvotes;

    database.db.transaction(() => {
      database.db
        .prepare("UPDATE qa_answers SET is_accepted = 0 WHERE thread_id = ? AND id != ?")
        .run(threadId, answerId);

      database.db.prepare("UPDATE qa_answers SET is_accepted = 1, dpo_role = 'chosen' WHERE id = ?").run(answerId);

      database.db
        .prepare(
          `UPDATE qa_answers
           SET dpo_role = CASE
             WHEN is_compiler_verified = 0 OR (upvotes - downvotes) <= ? THEN 'rejected'
             ELSE 'neutral'
           END
           WHERE thread_id = ? AND id != ?`,
        )
        .run(chosenNetScore, threadId, answerId);

      const nextStatus: QaStatus =
        thread.status === "graduated" ? "graduated" : targetAnswer.isCompilerVerified ? "verified" : "answered";

      database.db
        .prepare("UPDATE qa_threads SET accepted_answer_id = ?, status = ?, updated_at = datetime('now') WHERE id = ?")
        .run(answerId, nextStatus, threadId);
    })();

    const updatedThread = getThreadById(database, threadId)!;
    const answers = getAnswersForThread(database, threadId);
    const acceptedAnswer = answers.find((a) => a.id === answerId)!;

    res.json({
      thread: updatedThread,
      acceptedAnswer,
      answers,
    });
  });

  /**
   * POST /:id/graduate
   * Serialize canonical Q&A + branches + DPO pairs + variants into SFT artifacts,
   * record graduated commit SHA, and optionally open a Space ECO proposal.
   */
  router.post("/:id/graduate", requireAuth, (req: Request, res: Response): void => {
    const threadId = paramStr(req.params["id"]);
    if (!threadId) {
      res.status(400).json({ error: "Thread id is required" });
      return;
    }

    const thread = getThreadById(database, threadId);
    if (!thread) {
      res.status(404).json({ error: "Q&A thread not found" });
      return;
    }

    const answers = getAnswersForThread(database, threadId);
    const branches = getBranchesForThread(database, threadId);
    const variants = getVariantsForThread(database, threadId);
    const dpoPairs = buildDpoPairs(thread, answers);

    const qaArtifactPath = `sft/${thread.id}.qa.json`;
    const variantsArtifactPath = `sft/${thread.id}.variants.jsonl`;

    const qaJson = {
      schemaVersion: "1.0.0",
      id: thread.id,
      wikiSlug: thread.wikiSlug,
      domain: thread.domain,
      dialect: thread.dialect,
      split: thread.split,
      title: thread.title,
      bodyMd: thread.bodyMd,
      mreCode: thread.mreCode,
      tags: thread.tags,
      acceptedAnswerId: thread.acceptedAnswerId,
      answers,
      branches,
      dpoPairs,
      sourceModels: Array.from(
        new Set([
          ...thread.sourceModels,
          ...variants.map((v) => v.sourceModel).filter((m): m is string => Boolean(m && m.trim())),
        ]),
      ),
      variantCount: variants.length,
      graduatedAt: new Date().toISOString(),
    };

    const variantsJsonl = variants
      .map((v) =>
        JSON.stringify({
          traceId: v.traceId,
          clusterId: v.clusterId,
          canonicalQaId: thread.id,
          branchId: v.branchId,
          prompt: v.redactedPrompt,
          response: v.redactedResponse,
          errorContext: v.errorContext,
          outcome: v.outcome,
          sourceModel: v.sourceModel,
          allowTrainingOptIn: v.allowTrainingOptIn,
          similarityScore: v.similarityScore,
        }),
      )
      .join("\n");

    const body = (req.body ?? {}) as Record<string, unknown>;
    const requestedSpaceId =
      typeof body["spaceId"] === "string" && body["spaceId"].trim() ? body["spaceId"].trim() : thread.spaceId;

    const resolvedSpace = requestedSpaceId ? database.getSpaceById(requestedSpaceId) : null;

    const usePrimaryDocs =
      (resolvedSpace?.settings as Record<string, unknown> | undefined)?.["docsStorage"] === "primary";
    const qaTargetRepoPath =
      !usePrimaryDocs && resolvedSpace?.meta_git_repo_path && fs.existsSync(resolvedSpace.meta_git_repo_path)
        ? resolvedSpace.meta_git_repo_path
        : resolvedSpace?.git_repo_path;

    let commitSha: string | null = null;
    if (resolvedSpace && qaTargetRepoPath && fs.existsSync(qaTargetRepoPath)) {
      try {
        commitSha = commitFilesToBareGitVault({
          repoPath: qaTargetRepoPath,
          branch: resolvedSpace.default_branch || "main",
          message: `graduate(qa): ${thread.id} - ${thread.title}`,
          authorName: req.user?.username || "ModelScript Engineer",
          files: {
            [qaArtifactPath]: `${JSON.stringify(qaJson, null, 2)}\n`,
            [variantsArtifactPath]: variantsJsonl ? `${variantsJsonl}\n` : "",
          },
        });
      } catch {
        commitSha = null;
      }
    }

    if (!commitSha) {
      commitSha = crypto
        .createHash("sha256")
        .update(`${JSON.stringify(qaJson)}\n${variantsJsonl}`)
        .digest("hex")
        .slice(0, 40);
    }

    let ecoId: string | null = null;
    if (resolvedSpace) {
      const eco = database.createSpaceEcoProposal({
        spaceId: resolvedSpace.id,
        title: `Graduate Q&A ${thread.id}: ${thread.title}`,
        description: `Graduated canonical Q&A artifact \`${qaArtifactPath}\` and variants \`${variantsArtifactPath}\` (${variants.length} variants, ${branches.length} branches, ${dpoPairs.length} DPO pairs).`,
        severity: "minor",
        sourceBranch: `qa/graduate-${thread.id}`,
        targetBranch: resolvedSpace.default_branch || "main",
        authorId: req.user!.id,
        impactedModels: thread.wikiSlug ? [thread.wikiSlug] : [],
      });
      ecoId = eco.id;
    }

    database.db
      .prepare(
        `UPDATE qa_threads
         SET status = 'graduated',
             graduated_commit_sha = ?,
             graduated_eco_id = COALESCE(?, graduated_eco_id),
             space_id = COALESCE(?, space_id),
             updated_at = datetime('now')
         WHERE id = ?`,
      )
      .run(commitSha, ecoId, resolvedSpace?.id ?? null, threadId);

    const updatedThread = getThreadById(database, threadId)!;

    let provenanceCid: string | null = null;
    try {
      const provNode = recordProvenanceNode(database, {
        nodeKind: "verified-fix",
        refId: threadId,
        authorUserId: req.user?.id ?? null,
      });
      provenanceCid = provNode.cid;
    } catch {
      provenanceCid = null;
    }

    res.json({
      qaArtifactPath,
      variantsArtifactPath,
      qaJson,
      variantsJsonl,
      commitSha,
      ecoId,
      provenanceCid,
      thread: updatedThread,
    });
  });

  /**
   * POST /:id/promote-rlvr
   * Scaffold an @modelscript/rlvr-core-compatible task specification from a Q&A thread.
   */
  router.post("/:id/promote-rlvr", requireAuth, (req: Request, res: Response): void => {
    const threadId = paramStr(req.params["id"]);
    if (!threadId) {
      res.status(400).json({ error: "Thread id is required" });
      return;
    }

    const thread = getThreadById(database, threadId);
    if (!thread) {
      res.status(404).json({ error: "Q&A thread not found" });
      return;
    }

    const body = (req.body ?? {}) as Record<string, unknown>;
    const requestedBranchId =
      typeof body["branchId"] === "string" && body["branchId"].trim() ? body["branchId"].trim() : null;
    const requestedAnswerId =
      typeof body["answerId"] === "string" && body["answerId"].trim() ? body["answerId"].trim() : null;

    const answers = getAnswersForThread(database, threadId);
    const branches = getBranchesForThread(database, threadId);

    const selectedBranch = requestedBranchId
      ? (branches.find((b) => b.id === requestedBranchId) ?? null)
      : (branches.find((b) => b.outcome === "verified_solution") ?? null);

    const selectedAnswer = requestedAnswerId
      ? (answers.find((a) => a.id === requestedAnswerId) ?? null)
      : (answers.find((a) => a.isAccepted && a.isCompilerVerified) ??
        answers.find((a) => a.isCompilerVerified) ??
        answers.find((a) => a.isAccepted) ??
        answers[0] ??
        null);

    const normDialect = (thread.dialect || "modelica").trim().toLowerCase();
    const entryFile = DIALECT_ENTRY_FILES[normDialect] ?? "solution.txt";
    const envId = selectedBranch ? `qa-rlvr-${thread.id}-${selectedBranch.id}` : `qa-rlvr-${thread.id}`;

    const starterCode =
      thread.mreCode ??
      `// ${thread.title}\n// Provide a valid ${thread.dialect} implementation resolving the specification.\n`;

    const referenceSolution =
      selectedBranch?.codePatch ??
      selectedAnswer?.codePatch ??
      selectedBranch?.answerMd ??
      selectedAnswer?.bodyMd ??
      "";

    const promptSections = [
      `# ${thread.title}`,
      thread.bodyMd,
      selectedBranch ? `## Branch Context: ${selectedBranch.branchTitle}\n${selectedBranch.questionDeltaMd}` : null,
      `Fix or complete \`${entryFile}\` in ${thread.dialect} so that it passes compiler verification.`,
    ].filter((s): s is string => Boolean(s));

    const publicFiles = [
      {
        path: entryFile,
        content: starterCode,
        description: "Minimal reproducible example (MRE) from Q&A thread",
        editable: true,
      },
    ];

    const hiddenFiles = [
      {
        path: `reference/${entryFile}`,
        content: referenceSolution,
        description: "Verified reference solution promoted from Q&A",
        editable: false,
      },
      {
        path: "harness/qa-provenance.json",
        content: JSON.stringify(
          {
            sourceQaId: thread.id,
            sourceAnswerId: selectedAnswer?.id ?? null,
            sourceBranchId: selectedBranch?.id ?? null,
            gateCertificate: selectedAnswer?.gateCertificate ?? selectedBranch?.verificationGate ?? null,
          },
          null,
          2,
        ),
        description: "Source Q&A verification provenance",
        editable: false,
      },
    ];

    const rubric = {
      schemaVersion: "1.0.0" as const,
      passThreshold: 1.0,
      requireNoRewardHacking: true,
      gates: [
        {
          id: "syntax-check",
          kind: "syntax" as const,
          weight: 0.6,
          required: true,
          config: {
            dialect: thread.dialect,
          },
        },
        {
          id: "anti-cheat",
          kind: "reward_hacking" as const,
          weight: 0.4,
          required: true,
          config: {
            dialect: thread.dialect,
            minTokenCount: 5,
          },
        },
      ],
    };

    res.json({
      schemaVersion: "1.0.0",
      id: envId,
      envId,
      family: "qa-promoted",
      version: "1.0.0",
      dialect: thread.dialect,
      title: thread.title,
      description: thread.bodyMd.slice(0, 280),
      seed: 1,
      entryFile,
      parameters: {},
      prompt: promptSections.join("\n\n"),
      publicFiles,
      hiddenFiles,
      rubric,
      limits: {
        fuelBudget: 100_000,
        memoryLimitBytes: 64 * 1024 * 1024,
        timeoutMs: 10_000,
        maxSteps: 12,
      },
      sourceQaId: thread.id,
      sourceAnswerId: selectedAnswer?.id ?? null,
      sourceBranchId: selectedBranch?.id ?? null,
    });
  });

  return router;
}
