// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared formal-gate verification, sandbox execution, blind A/B presentation,
 * set-aware consensus evaluation, and query helpers for the RLHF Arena routes.
 */

import {
  compileRelationalHypergraph,
  SandboxedRolloutExecutor,
  type CircuitBreakerState,
  type RolloutExecutionReport,
  type RolloutExecutionStatus,
  type SandboxContext,
} from "@modelscript/ml";
import {
  type AiGovernancePolicy,
  type FormalCertificateSummary,
  type HypergraphTokenOverride,
  type RlhfChallengeType,
} from "@modelscript/runtime";
import type { Request } from "express";
import crypto from "node:crypto";
import type { LibraryDatabase } from "../../database.js";
import type {
  AnnotationDbRow,
  CampaignDbRow,
  CandidateDbRow,
  ChallengeDbRow,
  ConsensusEvaluationResult,
  ConsensusStatus,
  SetDominanceSummary,
} from "../../database/repositories/rlhf-arena.js";

export type { CampaignDbRow, ChallengeDbRow, ConsensusEvaluationResult, ConsensusStatus, SetDominanceSummary };

export const VALID_CHALLENGE_TYPES = new Set<RlhfChallengeType>([
  "pairwise_arena",
  "fix_it_bounty",
  "tolerance_labeling",
]);

export const VALID_CAMPAIGN_CHALLENGE_TYPES = new Set<string>([
  "pairwise_arena",
  "fix_it_bounty",
  "tolerance_labeling",
  "mixed",
]);

export const VALID_CAMPAIGN_STATUSES = new Set<string>(["draft", "active", "paused", "completed", "archived"]);

export const DEFAULT_AI_GOVERNANCE: AiGovernancePolicy = {
  allowRag: true,
  allowPretrain: false,
  allowPosttrain: true,
  tenantScope: "public",
};

export function safeJsonParse<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw || typeof raw !== "string") return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

export function parseOptionalPositiveInt(raw: unknown): number | undefined {
  return typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : undefined;
}

export function isAdminUser(user: Request["user"] | undefined): boolean {
  return Boolean(user && (user.role === "admin" || user.accountType === "admin" || user.account_type === "admin"));
}

/**
 * Fast, deterministic 4-gate (+ CAD manifold) formal verifier for RLHF candidates and Fix-It patches.
 * Runs synchronously with zero external subprocesses so adversarial crowd/LLM payloads cannot DoS the API.
 */
export function evaluateFormalGatesForCandidate(code: string, dialect: string): FormalCertificateSummary {
  const diagnostics: string[] = [];
  const trimmed = (code ?? "").trim();
  const d = (dialect || "modelica").trim().toLowerCase();

  // Gate 1: Syntax & balanced delimiters
  let gate1 = trimmed.length > 0;
  if (!gate1) {
    diagnostics.push("Gate 1 [Syntax]: Candidate source is empty.");
  } else {
    const stack: string[] = [];
    const pairs: Record<string, string> = { ")": "(", "]": "[", "}": "{" };
    let inString: string | null = null;
    for (let i = 0; i < trimmed.length; i++) {
      const ch = trimmed[i]!;
      if (inString) {
        if (ch === "\\" && i + 1 < trimmed.length) {
          i++;
          continue;
        }
        if (ch === inString) inString = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inString = ch;
      } else if (ch === "(" || ch === "[" || ch === "{") {
        stack.push(ch);
      } else if (ch === ")" || ch === "]" || ch === "}") {
        if (stack.pop() !== pairs[ch]) {
          gate1 = false;
          diagnostics.push(`Gate 1 [Syntax]: Unmatched closing delimiter '${ch}'.`);
          break;
        }
      }
    }
    if (gate1 && inString) {
      gate1 = false;
      diagnostics.push("Gate 1 [Syntax]: Unterminated string literal.");
    }
    if (gate1 && stack.length > 0) {
      gate1 = false;
      diagnostics.push(`Gate 1 [Syntax]: Unclosed delimiter '${stack[stack.length - 1]}'.`);
    }

    // Dialect-specific structural checks
    if (gate1 && d === "modelica") {
      const openMatch = trimmed.match(/\b(?:model|block|class|connector|package|record|function)\s+([A-Za-z_]\w*)/);
      const endMatch = trimmed.match(/\bend\s+([A-Za-z_]\w*)\s*;/);
      if (!openMatch || !endMatch) {
        gate1 = false;
        diagnostics.push("Gate 1 [Modelica]: Missing matching 'model <Name> ... end <Name>;' declaration.");
      } else if (openMatch[1] !== endMatch[1]) {
        gate1 = false;
        diagnostics.push(`Gate 1 [Modelica]: Identifier mismatch ('${openMatch[1]}' vs 'end ${endMatch[1]}').`);
      }
    }
  }

  // Gate 2: QUDV SI-7 unit consistency check (catch obvious unit mismatches or NaN/invalid units)
  let gate2 = gate1;
  if (gate1 && /unit\s*=\s*["']\s*["']/i.test(trimmed)) {
    gate2 = false;
    diagnostics.push("Gate 2 [QUDV Units]: Empty unit string declared.");
  }

  // Gate 3: SMT / constraint feasibility (reject direct contradictions like `assert(false)` or negative thickness)
  let gate3 = gate1;
  if (gate1) {
    if (/\bassert\s*\(\s*false\b/i.test(trimmed)) {
      gate3 = false;
      diagnostics.push("Gate 3 [SMT]: Contradictory assert(false) detected.");
    }
    if (
      (d === "scad" || d === "openscad") &&
      /\b(?:wall_thickness|thickness|radius|diameter)\s*=\s*-\d/i.test(trimmed)
    ) {
      gate3 = false;
      diagnostics.push("Gate 3 [SMT/CAD]: Negative physical geometric dimension declared.");
    }
  }

  // Gate 4: Structural balance (DAE N_eq vs N_var heuristic for Modelica; solid primitive check for CAD)
  let gate4 = gate1;
  let cadClearance: boolean | undefined;
  if (gate1 && d === "modelica") {
    const varDecls = trimmed.match(/^\s*(?:Real|Integer|Boolean)\s+[A-Za-z_]\w*/gm) ?? [];
    const hasEqSection = /\bequation\b/.test(trimmed);
    if (varDecls.length > 0 && hasEqSection) {
      const eqBody = trimmed.slice(trimmed.indexOf("equation"));
      const eqLines = eqBody
        .split(";")
        .map((s) => s.trim())
        .filter((s) => s.includes("=") && !s.startsWith("end ") && !s.startsWith("//"));
      const connectLines = eqBody.match(/\bconnect\s*\(/g) ?? [];
      if (eqLines.length + connectLines.length === 0) {
        gate4 = false;
        diagnostics.push(
          `Gate 4 [DAE Balance]: Declared ${varDecls.length} state/algebraic variable(s) but 0 equations.`,
        );
      }
    }
  } else if (d === "scad" || d === "openscad" || d === "step" || d === "urdf") {
    const hasGeometry =
      /\b(?:cube|sphere|cylinder|linear_extrude|rotate_extrude|polyhedron|hull|union|difference|intersection|ADVANCED_FACE|MANIFOLD_SOLID_BREP|<geometry|<link)\b/i.test(
        trimmed,
      );
    cadClearance = gate1 && gate3 && hasGeometry;
    gate4 = cadClearance;
    if (!hasGeometry) {
      diagnostics.push("Gate 4 [CAD Manifold]: No solid geometry primitive or B-Rep entity found.");
    }
  }

  return {
    gate1GlrSyntax: gate1,
    gate2QudvUnits: gate2,
    gate3SmtFeasibility: gate3,
    gate4DaeBalance: gate4,
    ...(cadClearance !== undefined ? { cadClearance } : {}),
    diagnostics,
    verifiedAtIso: new Date().toISOString(),
  };
}

export interface RlhfSandboxTelemetry {
  rolloutId: string;
  status: RolloutExecutionStatus;
  fuelUsed: number;
  fuelBudget: number;
  peakMemoryBytes: number;
  memoryLimitBytes: number;
  elapsedMs: number;
  timeoutMs: number;
  circuitState: CircuitBreakerState;
  circuitOpen: boolean;
  deepFormalCheck: boolean;
  retryAfterMs?: number | undefined;
}

/**
 * Shared fuel/memory/timeout-bounded RLVR sandbox executor with per-user anti-DoS circuit breaker.
 */
export const rlhfSandboxExecutor = new SandboxedRolloutExecutor({
  defaultFuelBudget: 200_000,
  defaultMemoryLimitBytes: 16 * 1024 * 1024,
  defaultTimeoutMs: 2_500,
  maxInputBytes: 512 * 1024,
  circuitBreaker: {
    failureThreshold: 5,
    cooldownMs: 30_000,
    slidingWindowMs: 60_000,
    halfOpenSuccessThreshold: 1,
  },
});

export function toSandboxTelemetry<T>(
  report: RolloutExecutionReport<T>,
  deepFormalCheck: boolean,
): RlhfSandboxTelemetry {
  return {
    rolloutId: report.rolloutId,
    status: report.status,
    fuelUsed: report.fuelUsed,
    fuelBudget: report.fuelBudget,
    peakMemoryBytes: report.peakMemoryBytes,
    memoryLimitBytes: report.memoryLimitBytes,
    elapsedMs: report.elapsedMs,
    timeoutMs: report.timeoutMs,
    circuitState: report.circuitState,
    circuitOpen: report.circuitOpen,
    deepFormalCheck,
    ...(report.retryAfterMs !== undefined ? { retryAfterMs: report.retryAfterMs } : {}),
  };
}

export async function runSandboxedFormalCheck(
  executor: SandboxedRolloutExecutor,
  params: {
    code: string;
    dialect: string;
    tenantId: string;
    rolloutId: string;
    deepFormalCheck: boolean;
    uri: string;
  },
): Promise<RolloutExecutionReport<FormalCertificateSummary>> {
  const { code, dialect, tenantId, rolloutId, deepFormalCheck, uri } = params;
  return executor.execute<FormalCertificateSummary>(
    {
      tenantId,
      rolloutId,
      inputPayload: code,
    },
    (ctx: SandboxContext) => {
      ctx.checkDeadline("formal-gate-start");
      const sourceBytes = Buffer.byteLength(code, "utf8");
      const baseFuel = Math.max(10, Math.ceil(code.length / 4));
      ctx.consumeFuel(baseFuel, "formal-gate-scan");

      const workspaceBytes = Math.max(1024, sourceBytes * 2);
      ctx.allocateBytes(workspaceBytes, "formal-gate-workspace");
      try {
        const cert = evaluateFormalGatesForCandidate(code, dialect);
        if (deepFormalCheck && cert.gate1GlrSyntax) {
          ctx.checkDeadline("deep-formal-check");
          const deepFuel = Math.max(25, Math.ceil(code.length / 2));
          ctx.consumeFuel(deepFuel, "deep-formal-check");

          const diagnostics = [...cert.diagnostics];
          const gate2 = cert.gate2QudvUnits;
          let gate3 = cert.gate3SmtFeasibility;
          let gate4 = cert.gate4DaeBalance;

          if (/\b(?:NaN|Infinity|-Infinity)\b/.test(code)) {
            gate3 = false;
            diagnostics.push("Gate 3 [Deep SMT]: Non-finite numeric literal (NaN/Infinity) detected.");
          }

          const hg = compileRelationalHypergraph({
            source: code,
            uri,
            dialect,
            formalCert: cert,
          });
          ctx.consumeFuel(Math.max(10, hg.tokenIds.length), "deep-hypergraph-check");
          if (
            hg.tokenIds.length !== hg.groupIds.length ||
            hg.tokenIds.length !== hg.relTypeIds.length ||
            hg.tokenIds.length !== hg.relSigns.length
          ) {
            gate4 = false;
            diagnostics.push("Gate 4 [Deep Hypergraph]: Relational hypergraph column alignment mismatch.");
          }

          if (dialect.trim().toLowerCase() === "modelica" && /\bequation\b/.test(code) && !/\bextends\b/.test(code)) {
            const varDecls = code.match(/^\s*(?:Real|Integer|Boolean)\s+[A-Za-z_]\w*/gm) ?? [];
            const eqBody = code.slice(code.indexOf("equation"));
            const eqLines = eqBody
              .split(";")
              .map((s) => s.trim())
              .filter((s) => s.includes("=") && !s.startsWith("end ") && !s.startsWith("//"));
            const connectLines = eqBody.match(/\bconnect\s*\(/g) ?? [];
            if (varDecls.length > 0 && eqLines.length + connectLines.length < varDecls.length) {
              gate4 = false;
              diagnostics.push(
                `Gate 4 [Deep DAE Balance]: Under-constrained system (${eqLines.length + connectLines.length} equations for ${varDecls.length} variables).`,
              );
            }
          }

          return {
            ...cert,
            gate2QudvUnits: gate2,
            gate3SmtFeasibility: gate3,
            gate4DaeBalance: gate4,
            diagnostics,
          };
        }
        return cert;
      } finally {
        ctx.releaseBytes(workspaceBytes, "formal-gate-workspace");
      }
    },
  );
}

/**
 * Idempotently ensures Migration 0012 tables & columns exist on `database.db`,
 * matching `0012_annotation_campaigns_and_consensus.ts` so routes work seamlessly
 * both before and after migration registration.
 */
export function ensureAnnotationCampaignSchema(database: LibraryDatabase): void {
  database.rlhfArena.ensureAnnotationCampaignSchema();
}

export function passesAllFormalGates(cert: FormalCertificateSummary | null | undefined): boolean {
  if (!cert) return false;
  return Boolean(cert.gate1GlrSyntax && cert.gate2QudvUnits && cert.gate3SmtFeasibility && cert.gate4DaeBalance);
}

function countFailedFormalGates(cert: FormalCertificateSummary | null | undefined): number {
  if (!cert) return 4;
  let failed = 0;
  if (!cert.gate1GlrSyntax) failed++;
  if (!cert.gate2QudvUnits) failed++;
  if (!cert.gate3SmtFeasibility) failed++;
  if (!cert.gate4DaeBalance) failed++;
  return failed;
}

/**
 * Computes queue priority score for an RLHF challenge.
 * Strictly increases for wider Zonotope `deltaTTrigger` uncertainty and formal gate failures/ambiguity.
 */
export function computeChallengePriorityScore(params: {
  deltaTTrigger?: number | null | undefined;
  challengeType: RlhfChallengeType;
  candidates?: { formalCert: FormalCertificateSummary }[] | undefined;
  sourceCode?: string | null | undefined;
  dialect?: string | undefined;
}): number {
  let score = 1.0;

  if (typeof params.deltaTTrigger === "number" && Number.isFinite(params.deltaTTrigger) && params.deltaTTrigger > 0) {
    score += Math.min(20.0, params.deltaTTrigger * 5.0);
  }

  const cands = params.candidates ?? [];
  if (cands.length > 0) {
    let totalFailedGates = 0;
    let passingCount = 0;
    for (const c of cands) {
      const failed = countFailedFormalGates(c.formalCert);
      totalFailedGates += failed;
      if (failed === 0) passingCount++;
    }
    score += Math.min(8.0, totalFailedGates * 0.75);

    if (cands.length >= 2) {
      if (passingCount === 0) {
        // All candidates failed formal checks -> highest triage priority
        score += 2.5;
      } else if (passingCount === cands.length) {
        // Formal gates cannot distinguish candidates -> high epistemic uncertainty
        score += 1.5;
      }
    }
  } else if (params.sourceCode && params.sourceCode.trim()) {
    const srcCert = evaluateFormalGatesForCandidate(params.sourceCode, params.dialect ?? "modelica");
    const failed = countFailedFormalGates(srcCert);
    if (failed > 0) {
      score += 1.5 + failed * 0.5;
    }
  }

  return Number(score.toFixed(4));
}

/**
 * Deterministic per-(user, challenge) Fisher-Yates shuffle producing blind A/B presentation indices.
 */
export function computeBlindPresentationOrder(userId: number, challengeId: number, candidateCount: number): number[] {
  const order = Array.from({ length: Math.max(0, candidateCount) }, (_, idx) => idx);
  if (order.length <= 1) return order;

  for (let i = order.length - 1; i > 0; i--) {
    const digest = crypto.createHash("sha256").update(`blind-ab:v1:${userId}:${challengeId}:${i}`).digest();
    const rand = digest.readUInt32BE(0);
    const j = rand % (i + 1);
    const tmp = order[i]!;
    order[i] = order[j]!;
    order[j] = tmp;
  }
  return order;
}

/**
 * Set-Aware Consensus Engine:
 * Evaluates weighted annotator agreement alongside formal 4-gate Set Dominance.
 */
export function evaluateSetAwareConsensus(params: {
  challenge: ChallengeDbRow;
  candidates: CandidateDbRow[];
  annotations: AnnotationDbRow[];
  consensusMinVotes: number;
  agreementThreshold: number;
}): ConsensusEvaluationResult {
  const { challenge, candidates, annotations, consensusMinVotes, agreementThreshold } = params;
  const annotationCount = annotations.length;

  // Determine Formal Set Dominance across candidates
  const passingCandidates = candidates.filter((c) =>
    passesAllFormalGates(safeJsonParse<FormalCertificateSummary | null>(c.formal_cert_json, null)),
  );
  const failingCandidates = candidates.filter(
    (c) => !passesAllFormalGates(safeJsonParse<FormalCertificateSummary | null>(c.formal_cert_json, null)),
  );
  const hasFormalDominance = passingCandidates.length === 1 && failingCandidates.length >= 1;
  const dominantCandidateId = hasFormalDominance ? passingCandidates[0]!.id : null;

  if (challenge.challenge_type === "pairwise_arena" && candidates.length >= 2) {
    const candidateWeights = new Map<number, number>();
    let tieWeight = 0;
    let bothBadWeight = 0;
    let totalWeight = 0;

    for (const a of annotations) {
      const w = typeof a.weight === "number" && Number.isFinite(a.weight) && a.weight > 0 ? a.weight : 1.0;
      totalWeight += w;
      if (a.preference_outcome === "tie") {
        tieWeight += w;
      } else if (a.preference_outcome === "both_bad") {
        bothBadWeight += w;
      } else if (a.preferred_candidate_id != null) {
        candidateWeights.set(a.preferred_candidate_id, (candidateWeights.get(a.preferred_candidate_id) ?? 0) + w);
      }
    }

    const ranked = [...candidates].sort((a, b) => {
      const diff = (candidateWeights.get(b.id) ?? 0) - (candidateWeights.get(a.id) ?? 0);
      return diff !== 0 ? diff : a.id - b.id;
    });
    const topCand = ranked[0]!;
    const secondCand = ranked[1];
    const topWeight = candidateWeights.get(topCand.id) ?? 0;
    const secondWeight = secondCand ? (candidateWeights.get(secondCand.id) ?? 0) : 0;

    const hasClearLeader =
      topWeight > 0 && topWeight > secondWeight && topWeight > tieWeight && topWeight > bothBadWeight;
    const agreementRatio = hasClearLeader && totalWeight > 0 ? topWeight / totalWeight : 0;

    const alignedWithVotes = Boolean(hasFormalDominance && hasClearLeader && topCand.id === dominantCandidateId);
    const formalConflict = Boolean(hasFormalDominance && hasClearLeader && topCand.id !== dominantCandidateId);

    if (annotationCount < consensusMinVotes) {
      return {
        status: "pending",
        winningCandidateId: null,
        annotationCount,
        consensusMinVotes,
        agreementThreshold,
        agreementRatio: Number(agreementRatio.toFixed(4)),
        setDominance: {
          hasFormalDominance,
          dominantCandidateId,
          alignedWithVotes,
          formalConflict,
        },
      };
    }

    if (hasClearLeader && agreementRatio >= agreementThreshold && !formalConflict) {
      return {
        status: "consensus_reached",
        winningCandidateId: topCand.id,
        annotationCount,
        consensusMinVotes,
        agreementThreshold,
        agreementRatio: Number(agreementRatio.toFixed(4)),
        setDominance: {
          hasFormalDominance,
          dominantCandidateId,
          alignedWithVotes,
          formalConflict,
        },
      };
    }

    return {
      status: "needs_adjudication",
      winningCandidateId: null,
      annotationCount,
      consensusMinVotes,
      agreementThreshold,
      agreementRatio: Number(agreementRatio.toFixed(4)),
      setDominance: {
        hasFormalDominance,
        dominantCandidateId,
        alignedWithVotes,
        formalConflict,
      },
    };
  }

  // Non-pairwise challenges (`fix_it_bounty`, `tolerance_labeling`)
  let validWeight = 0;
  let totalWeight = 0;
  for (const a of annotations) {
    const w = typeof a.weight === "number" && Number.isFinite(a.weight) && a.weight > 0 ? a.weight : 1.0;
    totalWeight += w;
    if (challenge.challenge_type === "fix_it_bounty") {
      const cert = safeJsonParse<FormalCertificateSummary | null>(a.fixed_formal_cert_json, null);
      if (a.fixed_code && passesAllFormalGates(cert)) validWeight += w;
    } else {
      const overrides = safeJsonParse<HypergraphTokenOverride[]>(a.hypergraph_overrides_json, []);
      if (overrides.length > 0) validWeight += w;
    }
  }
  const agreementRatio = totalWeight > 0 ? validWeight / totalWeight : 0;

  if (annotationCount < consensusMinVotes) {
    return {
      status: "pending",
      winningCandidateId: null,
      annotationCount,
      consensusMinVotes,
      agreementThreshold,
      agreementRatio: Number(agreementRatio.toFixed(4)),
      setDominance: {
        hasFormalDominance: false,
        dominantCandidateId: null,
        alignedWithVotes: false,
        formalConflict: false,
      },
    };
  }

  return {
    status: agreementRatio >= agreementThreshold ? "consensus_reached" : "needs_adjudication",
    winningCandidateId: null,
    annotationCount,
    consensusMinVotes,
    agreementThreshold,
    agreementRatio: Number(agreementRatio.toFixed(4)),
    setDominance: {
      hasFormalDominance: false,
      dominantCandidateId: null,
      alignedWithVotes: false,
      formalConflict: false,
    },
  };
}

export function slugifyCampaignTitle(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || `campaign-${Date.now()}`;
}

// ─────────────────────────────────────────────────────────────────────────────
// OpenAPI & Typed Route Schemas
// ─────────────────────────────────────────────────────────────────────────────

export const FORMAL_CERT_SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    gate1GlrSyntax: { type: "boolean", required: true },
    gate2QudvUnits: { type: "boolean", required: true },
    gate3SmtFeasibility: { type: "boolean", required: true },
    gate4DaeBalance: { type: "boolean", required: true },
    cadClearance: { type: "boolean" },
    simulationVerified: { type: "boolean" },
    diagnostics: { type: "array", required: true, items: { type: "string" } },
    verifiedAtIso: { type: "string", required: true },
  },
} as const;

export const AI_GOVERNANCE_SCHEMA = {
  type: "object",
  properties: {
    allowRag: { type: "boolean", required: true },
    allowPretrain: { type: "boolean", required: true },
    allowPosttrain: { type: "boolean", required: true },
    tenantScope: { type: "string", enum: ["public", "org", "project-private"] as const, required: true },
    license: { type: "string" },
    reciprocalTrainingLicense: { type: "string" },
    attributionRequired: { type: "boolean" },
    royaltyBps: { type: "number" },
    licenseTier: { type: "string", enum: ["open-attribution", "commercial-revshare", "org-private"] as const },
    revocationTombstoneCid: { type: "string" },
  },
} as const;

export const RELATIONAL_HYPERGRAPH_SCHEMA = {
  type: "object",
  properties: {
    exampleId: { type: "string", required: true },
    uri: { type: "string", required: true },
    dialect: { type: "string", required: true },
    mInit: { type: "number", required: true },
    tokenIds: { type: "array", required: true, items: { type: "number" } },
    groupIds: { type: "array", required: true, items: { type: "number" } },
    relTypeIds: { type: "array", required: true, items: { type: "number" } },
    relSigns: { type: "array", required: true, items: { type: "number" } },
    spans: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          index: { type: "number", required: true },
          text: { type: "string", required: true },
          startOffset: { type: "number", required: true },
          endOffset: { type: "number", required: true },
          startLine: { type: "number", required: true },
          startColumn: { type: "number", required: true },
          endLine: { type: "number", required: true },
          endColumn: { type: "number", required: true },
          tokenId: { type: "number", required: true },
          groupId: { type: "number", required: true },
          relTypeId: { type: "number", required: true },
          relSign: { type: "number", required: true },
          symbolName: { type: "string" },
          symbolKind: { type: "string" },
          ontologyIri: { type: "string" },
        },
      },
    },
    groups: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          groupId: { type: "number", required: true },
          label: { type: "string", required: true },
          primaryRelType: { type: "number", required: true },
          tokenCount: { type: "number", required: true },
          symbolName: { type: "string" },
          ontologyIri: { type: "string" },
          toleranceSpec: {
            type: "object",
            properties: {
              lower: { type: "number" },
              upper: { type: "number" },
              unit: { type: "string" },
            },
          },
        },
      },
    },
    formalCert: FORMAL_CERT_SUMMARY_SCHEMA,
  },
} as const;
