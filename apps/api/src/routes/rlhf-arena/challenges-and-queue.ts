// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLHF Arena Queue, Challenge Creation, Inspection, Skip/Flag & Annotation Routes.
 */

import {
  applyHypergraphOverrides,
  compileRelationalHypergraph,
  type RolloutExecutionReport,
  type SandboxedRolloutExecutor,
} from "@modelscript/ml";
import {
  type AiGovernancePolicy,
  type FormalCertificateSummary,
  type HypergraphTokenOverride,
  type RlhfChallengeType,
} from "@modelscript/runtime";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../../database.js";
import type { CandidateDbRow } from "../../database/repositories/rlhf-arena.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { settleCampaignBounty } from "../../services/provenance-attribution.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  AI_GOVERNANCE_SCHEMA,
  computeBlindPresentationOrder,
  computeChallengePriorityScore,
  DEFAULT_AI_GOVERNANCE,
  evaluateSetAwareConsensus,
  FORMAL_CERT_SUMMARY_SCHEMA,
  parseOptionalPositiveInt,
  passesAllFormalGates,
  RELATIONAL_HYPERGRAPH_SCHEMA,
  runSandboxedFormalCheck,
  safeJsonParse,
  toSandboxTelemetry,
  VALID_CHALLENGE_TYPES,
  type RlhfSandboxTelemetry,
} from "./arena-helpers.js";

function sendSandboxFailure<T>(
  res: Response,
  report: RolloutExecutionReport<T>,
  sandboxTelemetry: RlhfSandboxTelemetry,
  fallbackError: string,
): Response {
  if (report.status === "circuit-open" || report.circuitOpen) {
    if (report.retryAfterMs !== undefined) {
      res.setHeader("Retry-After", String(Math.max(1, Math.ceil(report.retryAfterMs / 1000))));
    }
    return res.status(429).json({
      error: report.error ?? "Sandbox anti-DoS circuit breaker is open for this tenant.",
      retryAfterMs: report.retryAfterMs,
      sandboxTelemetry,
    });
  }
  return res.status(422).json({
    error: report.error ?? fallbackError,
    sandboxTelemetry,
  });
}

export function challengesAndQueueRouter(database: LibraryDatabase, sandboxExecutor: SandboxedRolloutExecutor): Router {
  const router = createRouter();

  /**
   * GET /api/v1/rlhf/queue/next
   * Returns the next highest-priority open, unannotated, unskipped challenge for the current user,
   * with deterministic per-(user, challenge) blind randomized `presentationOrder` hiding raw labels.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/rlhf",
      path: "/queue/next",
      summary: "Fetch next RLHF annotation queue challenge",
      tags: ["rlhf"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      query: {
        type: "object",
        properties: {
          spaceId: { type: "string", description: "Filter by Space ID." },
          space_id: { type: "string", description: "Snake-case alias for spaceId." },
          dialect: { type: "string", description: "Filter by engineering dialect." },
          challengeType: { type: "string", description: "Filter by challenge type." },
          campaignId: { type: "string", description: "Filter by campaign ID." },
        },
      } as const,
      responses: {
        200: {
          description: "Next queued challenge or empty queue result",
          schema: {
            type: "object",
            properties: {
              challenge: {
                type: "object",
                required: true,
                nullable: true,
                properties: {
                  id: { type: "number", required: true },
                  postId: { type: "number", required: true, nullable: true },
                  campaignId: { type: "number", required: true, nullable: true },
                  spaceId: { type: "string", required: true, nullable: true },
                  createdBy: { type: "number", required: true, nullable: true },
                  challengeType: {
                    type: "string",
                    enum: ["pairwise_arena", "fix_it_bounty", "tolerance_labeling"] as const,
                    required: true,
                  },
                  dialect: { type: "string", required: true },
                  title: { type: "string", required: true },
                  prompt: { type: "string", required: true },
                  sourceCode: { type: "string", required: true, nullable: true },
                  sourceHypergraph: { ...RELATIONAL_HYPERGRAPH_SCHEMA, required: true, nullable: true },
                  deltaTTrigger: { type: "number", required: true, nullable: true },
                  priorityScore: { type: "number", required: true },
                  consensusStatus: {
                    type: "string",
                    enum: ["pending", "consensus_reached", "needs_adjudication", "adjudicated"] as const,
                    required: true,
                  },
                  status: { type: "string", required: true },
                  skipCount: { type: "number", required: true },
                  flagCount: { type: "number", required: true },
                  blindMode: { type: "boolean", required: true },
                  presentationOrder: { type: "array", required: true, items: { type: "number" } },
                  candidates: {
                    type: "array",
                    required: true,
                    items: {
                      type: "object",
                      properties: {
                        id: { type: "number", required: true },
                        slotIndex: { type: "number", required: true },
                        blindLabel: { type: "string", required: true },
                        label: { type: "string", required: true },
                        code: { type: "string", required: true },
                        dialect: { type: "string", required: true },
                        artifactId: { type: "string", required: true, nullable: true },
                        mInit: { type: "number", required: true },
                        tokenCount: { type: "number", required: true },
                        formalCert: { ...FORMAL_CERT_SUMMARY_SCHEMA, required: true, nullable: true },
                        hypergraph: { ...RELATIONAL_HYPERGRAPH_SCHEMA, required: true },
                      },
                    },
                  },
                  createdAt: { type: "string", required: true },
                },
              },
              presentationOrder: { type: "array", required: true, items: { type: "number" } },
              remainingCount: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      try {
        const userId = req.user!.id;
        const spaceId =
          typeof query.spaceId === "string"
            ? query.spaceId.trim()
            : typeof query.space_id === "string"
              ? query.space_id.trim()
              : undefined;
        const dialect = typeof query.dialect === "string" ? query.dialect.trim().toLowerCase() : undefined;
        const rawChallengeType = typeof query.challengeType === "string" ? query.challengeType.trim() : undefined;
        const challengeType =
          rawChallengeType && VALID_CHALLENGE_TYPES.has(rawChallengeType as RlhfChallengeType)
            ? (rawChallengeType as RlhfChallengeType)
            : undefined;
        const campaignId = parseOptionalPositiveInt(query.campaignId);

        const {
          remainingCount,
          challenge: row,
          candidates: candRows,
        } = database.rlhfArena.getNextQueueChallenge({
          userId,
          spaceId: spaceId || undefined,
          dialect,
          campaignId,
          challengeType,
        });

        if (remainingCount === 0 || !row) {
          send(200, {
            challenge: null,
            presentationOrder: [],
            remainingCount: 0,
          });
          return;
        }

        const presentationOrder = computeBlindPresentationOrder(userId, row.id, candRows.length);

        const blindCandidates = presentationOrder.map((origIdx, slotIdx) => {
          const cand = candRows[origIdx]!;
          const blindLabel = `Option ${slotIdx + 1}`;
          const hypergraph = compileRelationalHypergraph({
            source: cand.code,
            uri: `rlhf://challenge/${row.id}/blind/${slotIdx + 1}.${cand.dialect}`,
            dialect: cand.dialect,
          });
          return {
            id: cand.id,
            slotIndex: slotIdx,
            blindLabel,
            label: blindLabel,
            code: cand.code,
            dialect: cand.dialect,
            artifactId: cand.artifact_id,
            mInit: cand.m_init,
            tokenCount: cand.token_count,
            formalCert: safeJsonParse<FormalCertificateSummary | null>(cand.formal_cert_json, null),
            hypergraph,
          };
        });

        const sourceHypergraph = row.source_code
          ? compileRelationalHypergraph({
              source: row.source_code,
              uri: `rlhf://challenge/${row.id}/source.${row.dialect}`,
              dialect: row.dialect,
            })
          : null;

        send(200, {
          challenge: {
            id: row.id,
            postId: row.post_id,
            campaignId: row.campaign_id,
            spaceId: row.space_id ?? null,
            createdBy: row.created_by,
            challengeType: row.challenge_type,
            dialect: row.dialect,
            title: row.title,
            prompt: row.prompt,
            sourceCode: row.source_code,
            sourceHypergraph,
            deltaTTrigger: row.delta_t_trigger,
            priorityScore: row.priority_score,
            consensusStatus: row.consensus_status,
            status: row.status,
            skipCount: row.skip_count,
            flagCount: row.flag_count,
            blindMode: true,
            presentationOrder,
            candidates: blindCandidates,
            createdAt: row.created_at,
          },
          presentationOrder,
          remainingCount,
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch next RLHF queue challenge") });
      }
    },
  );

  /**
   * GET /api/v1/rlhf/challenges
   * List open/resolved RLHF annotation challenges with candidate formal badges & vote counts.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/rlhf",
      path: "/challenges",
      summary: "List RLHF annotation challenges",
      tags: ["rlhf"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          spaceId: { type: "string", description: "Filter by Space ID." },
          space_id: { type: "string", description: "Snake-case alias for spaceId." },
          dialect: { type: "string", description: "Filter by engineering dialect." },
          challengeType: { type: "string", description: "Filter by challenge type." },
          status: { type: "string", description: "Filter by status (default: open)." },
          consensusStatus: { type: "string", description: "Filter by consensus status." },
          campaignId: { type: "string", description: "Filter by campaign ID." },
          limit: { type: "number", description: "Maximum number of challenges to return (1-100)." },
        },
      } as const,
      responses: {
        200: {
          description: "List of RLHF challenges",
          schema: {
            type: "object",
            properties: {
              challenges: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    postId: { type: "number", required: true, nullable: true },
                    campaignId: { type: "number", required: true, nullable: true },
                    spaceId: { type: "string", required: true, nullable: true },
                    createdBy: { type: "number", required: true, nullable: true },
                    challengeType: {
                      type: "string",
                      enum: ["pairwise_arena", "fix_it_bounty", "tolerance_labeling"] as const,
                      required: true,
                    },
                    dialect: { type: "string", required: true },
                    title: { type: "string", required: true },
                    prompt: { type: "string", required: true },
                    deltaTTrigger: { type: "number", required: true, nullable: true },
                    priorityScore: { type: "number", required: true },
                    consensusStatus: {
                      type: "string",
                      enum: ["pending", "consensus_reached", "needs_adjudication", "adjudicated"] as const,
                      required: true,
                    },
                    winningCandidateId: { type: "number", required: true, nullable: true },
                    skipCount: { type: "number", required: true },
                    flagCount: { type: "number", required: true },
                    status: { type: "string", required: true },
                    annotationCount: { type: "number", required: true },
                    aiGovernance: { ...AI_GOVERNANCE_SCHEMA, required: true },
                    candidates: {
                      type: "array",
                      required: true,
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "number", required: true },
                          label: { type: "string", required: true },
                          dialect: { type: "string", required: true },
                          artifactId: { type: "string", required: true, nullable: true },
                          mInit: { type: "number", required: true },
                          tokenCount: { type: "number", required: true },
                          formalCert: { ...FORMAL_CERT_SUMMARY_SCHEMA, required: true, nullable: true },
                        },
                      },
                    },
                    createdAt: { type: "string", required: true },
                  },
                },
              },
              total: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const spaceId =
          typeof query.spaceId === "string"
            ? query.spaceId.trim()
            : typeof query.space_id === "string"
              ? query.space_id.trim()
              : undefined;
        const dialect = typeof query.dialect === "string" ? query.dialect.trim().toLowerCase() : undefined;
        const rawChallengeType = typeof query.challengeType === "string" ? query.challengeType.trim() : undefined;
        const challengeType =
          rawChallengeType && VALID_CHALLENGE_TYPES.has(rawChallengeType as RlhfChallengeType)
            ? (rawChallengeType as RlhfChallengeType)
            : undefined;
        const status = typeof query.status === "string" ? query.status.trim() : "open";
        const consensusStatus = typeof query.consensusStatus === "string" ? query.consensusStatus.trim() : undefined;
        const campaignId = parseOptionalPositiveInt(query.campaignId);
        const limit = Math.min(100, Math.max(1, Number(query.limit ?? 25) || 25));

        const rows = database.rlhfArena.listChallengesWithCounts({
          spaceId: spaceId || undefined,
          status,
          dialect,
          challengeType,
          campaignId,
          consensusStatus,
          limit,
        });

        const items = rows.map(({ challenge: row, candidates: candRows }) => {
          const candidates = candRows.map((cand) => ({
            id: cand.id,
            label: cand.label,
            dialect: cand.dialect,
            artifactId: cand.artifact_id,
            mInit: cand.m_init,
            tokenCount: cand.token_count,
            formalCert: safeJsonParse<FormalCertificateSummary | null>(cand.formal_cert_json, null),
          }));
          return {
            id: row.id,
            postId: row.post_id,
            campaignId: row.campaign_id,
            spaceId: row.space_id ?? null,
            createdBy: row.created_by,
            challengeType: row.challenge_type,
            dialect: row.dialect,
            title: row.title,
            prompt: row.prompt,
            deltaTTrigger: row.delta_t_trigger,
            priorityScore: row.priority_score,
            consensusStatus: row.consensus_status,
            winningCandidateId: row.winning_candidate_id,
            skipCount: row.skip_count,
            flagCount: row.flag_count,
            status: row.status,
            annotationCount: row.annotation_count,
            aiGovernance: safeJsonParse<AiGovernancePolicy>(row.ai_governance_json, { ...DEFAULT_AI_GOVERNANCE }),
            candidates,
            createdAt: row.created_at,
          };
        });

        send(200, { challenges: items, total: items.length });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to process RLHF arena request") });
      }
    },
  );

  /**
   * GET /api/v1/rlhf/challenges/:id
   * Fetch full challenge details for the Split-View Embedded ModelScript Annotator.
   */
  router.get("/challenges/:id", optionalAuth, (req: Request, res: Response) => {
    try {
      const challengeId = Number(req.params["id"]);
      if (!Number.isInteger(challengeId) || challengeId <= 0) {
        return res.status(400).json({ error: "Invalid challenge ID." });
      }

      const details = database.rlhfArena.getChallengeDetails(challengeId);
      if (!details) {
        return res.status(404).json({ error: "RLHF challenge not found." });
      }

      const { challenge: row, candidates: candRows, annotations: annRows } = details;

      // Aggregate reputation-weighted votes per candidate
      const weightedVotes: Record<number, number> = {};
      let tieWeight = 0;
      let bothBadWeight = 0;
      for (const a of annRows) {
        if (a.preference_outcome === "tie") {
          tieWeight += a.weight;
        } else if (a.preference_outcome === "both_bad") {
          bothBadWeight += a.weight;
        } else if (a.preferred_candidate_id != null) {
          weightedVotes[a.preferred_candidate_id] = (weightedVotes[a.preferred_candidate_id] ?? 0) + a.weight;
        }
      }

      const candidates = candRows.map((cand) => {
        const hypergraph = compileRelationalHypergraph({
          source: cand.code,
          uri: `rlhf://challenge/${challengeId}/candidate/${cand.label}.${cand.dialect}`,
          dialect: cand.dialect,
        });
        return {
          id: cand.id,
          label: cand.label,
          code: cand.code,
          dialect: cand.dialect,
          artifactId: cand.artifact_id,
          mInit: cand.m_init,
          tokenCount: cand.token_count,
          formalCert: safeJsonParse<FormalCertificateSummary | null>(cand.formal_cert_json, null),
          weightedVotes: Number((weightedVotes[cand.id] ?? 0).toFixed(3)),
          hypergraph,
        };
      });

      const myAnnotation = req.user?.id ? annRows.find((a) => a.user_id === req.user!.id) : undefined;

      const sourceHypergraph = row.source_code
        ? compileRelationalHypergraph({
            source: row.source_code,
            uri: `rlhf://challenge/${challengeId}/source.${row.dialect}`,
            dialect: row.dialect,
          })
        : null;

      return res.json({
        challenge: {
          id: row.id,
          postId: row.post_id,
          campaignId: row.campaign_id,
          spaceId: row.space_id ?? null,
          createdBy: row.created_by,
          challengeType: row.challenge_type,
          dialect: row.dialect,
          title: row.title,
          prompt: row.prompt,
          sourceCode: row.source_code,
          sourceHypergraph,
          deltaTTrigger: row.delta_t_trigger,
          priorityScore: row.priority_score,
          consensusStatus: row.consensus_status,
          winningCandidateId: row.winning_candidate_id,
          adjudicatedBy: row.adjudicated_by,
          adjudicationNotes: row.adjudication_notes,
          skipCount: row.skip_count,
          flagCount: row.flag_count,
          status: row.status,
          aiGovernance: safeJsonParse<AiGovernancePolicy>(row.ai_governance_json, { ...DEFAULT_AI_GOVERNANCE }),
          candidates,
          stats: {
            totalAnnotations: annRows.length,
            tieWeight: Number(tieWeight.toFixed(3)),
            bothBadWeight: Number(bothBadWeight.toFixed(3)),
          },
          myAnnotation: myAnnotation
            ? {
                preferredCandidateId: myAnnotation.preferred_candidate_id,
                preferenceOutcome: myAnnotation.preference_outcome,
                rationaleTags: safeJsonParse<string[]>(myAnnotation.rationale_tags_json, []),
                notes: myAnnotation.notes,
                fixedCode: myAnnotation.fixed_code,
                hypergraphOverrides: safeJsonParse<HypergraphTokenOverride[] | null>(
                  myAnnotation.hypergraph_overrides_json,
                  null,
                ),
              }
            : null,
          createdAt: row.created_at,
        },
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to process RLHF arena request") });
    }
  });

  /**
   * POST /api/v1/rlhf/challenges
   * Create an RLHF annotation challenge (pairwise arena, fix-it bounty, or tolerance labeling),
   * automatically computing 4-column hypergraph `m_init`, Zonotope/gate-aware `priority_score`,
   * and running 4-gate formal verification inside the fuel/memory/timeout-bounded RLVR sandbox.
   */
  router.post("/challenges", requireAuth, async (req: Request, res: Response) => {
    try {
      const body = req.body as {
        postId?: number | null | undefined;
        campaignId?: number | null | undefined;
        spaceId?: string | null | undefined;
        space_id?: string | null | undefined;
        challengeType?: string | undefined;
        dialect?: string | undefined;
        title?: string | undefined;
        prompt?: string | undefined;
        sourceCode?: string | undefined;
        deltaTTrigger?: number | undefined;
        isHoneypot?: boolean | undefined;
        goldAnswer?: { preferredLabel?: string | undefined } | undefined;
        aiGovernance?: AiGovernancePolicy | undefined;
        deepFormalCheck?: boolean | undefined;
        candidates?: { label?: string; code?: string; dialect?: string; artifactId?: string | number }[] | undefined;
      };

      const challengeType = (body.challengeType ?? "pairwise_arena") as RlhfChallengeType;
      if (!VALID_CHALLENGE_TYPES.has(challengeType)) {
        return res.status(400).json({ error: `Invalid challengeType '${String(body.challengeType)}'.` });
      }
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
      const dialect =
        typeof body.dialect === "string" && body.dialect.trim() ? body.dialect.trim().toLowerCase() : "modelica";
      if (!title || !prompt) {
        return res.status(400).json({ error: "Both 'title' and 'prompt' are required." });
      }

      let campaignId: number | null = null;
      if (body.campaignId !== undefined && body.campaignId !== null) {
        const parsedCampaignId = Number(body.campaignId);
        if (!Number.isInteger(parsedCampaignId) || parsedCampaignId <= 0) {
          return res.status(400).json({ error: "Invalid campaignId." });
        }
        if (!database.rlhfArena.campaignExists(parsedCampaignId)) {
          return res.status(404).json({ error: `Campaign #${parsedCampaignId} not found.` });
        }
        campaignId = parsedCampaignId;
      }

      const rawCandidates = Array.isArray(body.candidates) ? body.candidates : [];
      if (challengeType === "pairwise_arena" && rawCandidates.length < 2) {
        return res.status(400).json({ error: "pairwise_arena challenges require at least 2 candidates." });
      }

      const governance: AiGovernancePolicy = {
        allowRag: body.aiGovernance?.allowRag ?? true,
        allowPretrain: body.aiGovernance?.allowPretrain ?? false,
        allowPosttrain: body.aiGovernance?.allowPosttrain ?? true,
        tenantScope: body.aiGovernance?.tenantScope ?? "public",
        ...(body.aiGovernance?.license ? { license: body.aiGovernance.license } : {}),
      };

      const tenantId = `user:${req.user!.id}`;
      const deepFormalCheck = Boolean(body.deepFormalCheck);

      // Run sandboxed formal gate verification for every untrusted candidate before opening DB transaction
      const verifiedCandidates: {
        label: string;
        candCode: string;
        candDialect: string;
        artifactId: string | null;
        cert: FormalCertificateSummary;
        sandboxTelemetry: RlhfSandboxTelemetry;
      }[] = [];

      for (let idx = 0; idx < rawCandidates.length; idx++) {
        const cand = rawCandidates[idx]!;
        const label = (cand.label && cand.label.trim()) || String.fromCharCode(65 + idx);
        const candCode = typeof cand.code === "string" ? cand.code : "";
        const candDialect = (cand.dialect && cand.dialect.trim().toLowerCase()) || dialect;
        const report = await runSandboxedFormalCheck(sandboxExecutor, {
          code: candCode,
          dialect: candDialect,
          tenantId,
          rolloutId: `rlhf-cand-${req.user!.id}-${Date.now()}-${idx}`,
          deepFormalCheck,
          uri: `rlhf://challenge/pending/candidate/${label}.${candDialect}`,
        });
        const sandboxTelemetry = toSandboxTelemetry(report, deepFormalCheck);
        if (!report.ok || !report.value) {
          return sendSandboxFailure(
            res,
            report,
            sandboxTelemetry,
            `Candidate '${label}' exceeded sandbox verification limits.`,
          );
        }
        verifiedCandidates.push({
          label,
          candCode,
          candDialect,
          artifactId: cand.artifactId != null ? String(cand.artifactId) : null,
          cert: report.value,
          sandboxTelemetry,
        });
      }

      const deltaTTrigger =
        typeof body.deltaTTrigger === "number" && Number.isFinite(body.deltaTTrigger) ? body.deltaTTrigger : null;
      const priorityScore = computeChallengePriorityScore({
        deltaTTrigger,
        challengeType,
        candidates: verifiedCandidates.map((vc) => ({ formalCert: vc.cert })),
        sourceCode: body.sourceCode ?? null,
        dialect,
      });

      const spaceIdRaw = body.spaceId ?? body.space_id;
      const spaceId = typeof spaceIdRaw === "string" && spaceIdRaw.trim() ? spaceIdRaw.trim() : null;

      const { challengeId: createdChallengeId, candidates: persistedCandidates } =
        database.rlhfArena.createChallengeWithCandidates({
          postId: body.postId ?? null,
          campaignId,
          spaceId,
          createdBy: req.user!.id,
          challengeType,
          dialect,
          title,
          prompt,
          sourceCode: body.sourceCode ?? null,
          deltaTTrigger,
          priorityScore,
          isHoneypot: Boolean(body.isHoneypot),
          goldAnswerJson: body.goldAnswer ? JSON.stringify(body.goldAnswer) : null,
          aiGovernanceJson: JSON.stringify(governance),
          verifiedCandidates: verifiedCandidates.map((vc) => ({
            label: vc.label,
            candCode: vc.candCode,
            candDialect: vc.candDialect,
            artifactId: vc.artifactId,
            cert: vc.cert,
          })),
        });

      const createdCandidates = persistedCandidates.map((cand, idx) => ({
        ...cand,
        formalCert: verifiedCandidates[idx]!.cert,
        sandboxTelemetry: verifiedCandidates[idx]!.sandboxTelemetry,
      }));

      return res.status(201).json({
        id: createdChallengeId,
        campaignId,
        spaceId,
        challengeType,
        dialect,
        title,
        priorityScore,
        consensusStatus: "pending",
        candidates: createdCandidates,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to process RLHF arena request") });
    }
  });

  /**
   * POST /api/v1/rlhf/challenges/:id/skip-or-flag
   * Records a user skip or flag on a challenge and atomically updates `skip_count` / `flag_count`.
   */
  router.post("/challenges/:id/skip-or-flag", requireAuth, (req: Request, res: Response) => {
    try {
      const challengeId = Number(req.params["id"]);
      if (!Number.isInteger(challengeId) || challengeId <= 0) {
        return res.status(400).json({ error: "Invalid challenge ID." });
      }

      if (!database.rlhfArena.challengeExists(challengeId)) {
        return res.status(404).json({ error: "RLHF challenge not found." });
      }

      const body = (req.body ?? {}) as {
        reason?: unknown;
        isFlag?: unknown;
        flag?: unknown;
      };
      const isFlag = Boolean(body.isFlag ?? body.flag);
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 500) : "";

      const { skipCount, flagCount } = database.rlhfArena.recordChallengeSkipOrFlag(
        challengeId,
        req.user!.id,
        reason,
        isFlag,
      );

      return res.json({
        success: true,
        challengeId,
        isFlag,
        reason,
        skipCount,
        flagCount,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to record skip/flag on RLHF challenge") });
    }
  });

  /**
   * POST /api/v1/rlhf/challenges/:id/annotate
   * Submit a pairwise preference, verified Fix-It patch, or relational `group_id`/tolerance override.
   * Automatically verifies Fix-It patches inside the RLVR sandbox, grades honeypots, and updates domain annotator reputation.
   */
  router.post("/challenges/:id/annotate", requireAuth, async (req: Request, res: Response) => {
    try {
      const challengeId = Number(req.params["id"]);
      if (!Number.isInteger(challengeId) || challengeId <= 0) {
        return res.status(400).json({ error: "Invalid challenge ID." });
      }

      const challenge = database.rlhfArena.getChallengeById(challengeId);
      if (!challenge) {
        return res.status(404).json({ error: "RLHF challenge not found." });
      }

      const body = req.body as {
        preferredCandidateId?: number | null | undefined;
        preferenceOutcome?: "candidate" | "tie" | "both_bad" | undefined;
        rationaleTags?: string[] | undefined;
        notes?: string | undefined;
        fixedCode?: string | undefined;
        deepFormalCheck?: boolean | undefined;
        hypergraphOverrides?: HypergraphTokenOverride[] | undefined;
      };

      const outcome = body.preferenceOutcome ?? "candidate";
      if (outcome !== "candidate" && outcome !== "tie" && outcome !== "both_bad") {
        return res.status(400).json({ error: "Invalid preferenceOutcome." });
      }

      // Verify candidate belongs to challenge when pairwise voting
      let preferredCandidate: CandidateDbRow | undefined;
      if (challenge.challenge_type === "pairwise_arena" && outcome === "candidate") {
        if (!body.preferredCandidateId) {
          return res.status(400).json({ error: "preferredCandidateId is required for pairwise preference." });
        }
        preferredCandidate = database.rlhfArena.getCandidateForChallenge(body.preferredCandidateId, challengeId);
        if (!preferredCandidate) {
          return res.status(400).json({ error: "Selected candidate does not belong to this challenge." });
        }
      }

      // Sandboxed formal gate verification for Fix-It Bounty patches
      let fixedCert: FormalCertificateSummary | null = null;
      let fixItSandboxTelemetry: RlhfSandboxTelemetry | undefined;
      let computeCreditsAwarded: number | undefined;
      let updatedCreditBalance: number | undefined;
      if (challenge.challenge_type === "fix_it_bounty") {
        if (typeof body.fixedCode !== "string" || !body.fixedCode.trim()) {
          return res.status(400).json({ error: "fixedCode is required for fix_it_bounty submissions." });
        }
        const deepFormalCheck = Boolean(body.deepFormalCheck);
        const tenantId = `user:${req.user!.id}`;
        const report = await runSandboxedFormalCheck(sandboxExecutor, {
          code: body.fixedCode,
          dialect: challenge.dialect,
          tenantId,
          rolloutId: `rlhf-fixit-${challengeId}-${req.user!.id}-${Date.now()}`,
          deepFormalCheck,
          uri: `rlhf://challenge/${challengeId}/fixit/${req.user!.id}.${challenge.dialect}`,
        });
        fixItSandboxTelemetry = toSandboxTelemetry(report, deepFormalCheck);
        if (!report.ok || !report.value) {
          return sendSandboxFailure(
            res,
            report,
            fixItSandboxTelemetry,
            "Submitted Fix-It patch exceeded sandbox verification limits.",
          );
        }
        fixedCert = report.value;
        if (!passesAllFormalGates(fixedCert)) {
          return res.status(422).json({
            error: "Submitted Fix-It patch failed formal verification gates.",
            formalCert: fixedCert,
            sandboxTelemetry: fixItSandboxTelemetry,
          });
        }

        // Prevent double-granting credits if the same user already submitted a verified fix for this bounty
        const alreadyRewarded = database.rlhfArena.hasPriorVerifiedFix(challengeId, req.user!.id);
        computeCreditsAwarded = alreadyRewarded ? 0 : deepFormalCheck ? 50 : 25;
      }

      // Validate tolerance / group_id overrides on tolerance_labeling challenges
      let previewMInit: number | undefined;
      if (Array.isArray(body.hypergraphOverrides) && body.hypergraphOverrides.length > 0) {
        const baseSource = challenge.source_code ?? preferredCandidate?.code ?? "";
        if (baseSource) {
          const baseHg = compileRelationalHypergraph({
            source: baseSource,
            uri: `rlhf://challenge/${challengeId}/source.${challenge.dialect}`,
            dialect: challenge.dialect,
          });
          const updatedHg = applyHypergraphOverrides(baseHg, body.hypergraphOverrides);
          previewMInit = updatedHg.mInit;
        }
      }

      // Fetch current annotator trust score for weighting
      const repRow = database.rlhfArena.getAnnotatorReputation(req.user!.id, challenge.dialect);
      let trustScore = repRow?.trust_score ?? 1.0;

      // Evaluate hidden honeypot accuracy if applicable
      let honeypotPassed: number | null = null;
      if (challenge.is_honeypot === 1 && challenge.gold_answer_json) {
        const gold = safeJsonParse<{ preferredLabel?: string }>(challenge.gold_answer_json, {});
        if (gold.preferredLabel && preferredCandidate) {
          const hit = preferredCandidate.label === gold.preferredLabel;
          honeypotPassed = hit ? 1 : 0;
          trustScore = hit
            ? Math.min(3.0, Number((trustScore + 0.15).toFixed(3)))
            : Math.max(0.2, Number((trustScore - 0.35).toFixed(3)));
        }
      }

      const rationaleTags = Array.isArray(body.rationaleTags)
        ? body.rationaleTags.filter((t): t is string => typeof t === "string").slice(0, 12)
        : [];

      const consensusResult = database.rlhfArena.submitAnnotationAndEvaluateConsensus(
        {
          challenge,
          userId: req.user!.id,
          preferredCandidateId: preferredCandidate?.id ?? null,
          outcome,
          rationaleTagsJson: JSON.stringify(rationaleTags),
          notes: typeof body.notes === "string" ? body.notes.slice(0, 2000) : "",
          fixedCode: body.fixedCode ?? null,
          fixedFormalCertJson: fixedCert ? JSON.stringify(fixedCert) : null,
          hypergraphOverridesJson: body.hypergraphOverrides ? JSON.stringify(body.hypergraphOverrides) : null,
          trustScore,
          honeypotPassed,
          hasFixedCert: Boolean(fixedCert),
        },
        (allCands, allAnns, consensusMinVotes, agreementThreshold) =>
          evaluateSetAwareConsensus({
            challenge,
            candidates: allCands,
            annotations: allAnns,
            consensusMinVotes,
            agreementThreshold,
          }),
      );

      let campaignBountySettlement: { settled: boolean; totalPointsAwarded: number; recipients: number } | undefined;
      if (consensusResult?.status === "consensus_reached") {
        try {
          campaignBountySettlement = settleCampaignBounty(database, challengeId, consensusResult.winningCandidateId);
        } catch {
          // Non-fatal bounty settlement
        }
      }

      if (computeCreditsAwarded && computeCreditsAwarded > 0 && typeof database.grantUserCredits === "function") {
        try {
          updatedCreditBalance = database.grantUserCredits(
            req.user!.id,
            computeCreditsAwarded,
            "rlhf_fix_it_bounty",
            `Verified Fix-It Bounty reward for challenge #${challengeId} (${challenge.dialect})`,
            {
              challengeId,
              dialect: challenge.dialect,
              deepFormalCheck: Boolean(body.deepFormalCheck),
              verifiedAtIso: fixedCert?.verifiedAtIso,
            },
          );
        } catch {
          // Keep verified Fix-It annotation response intact if wallet ledger is unavailable
        }
      }

      return res.json({
        success: true,
        challengeId,
        appliedWeight: trustScore,
        ...(consensusResult ? { consensus: consensusResult } : {}),
        ...(campaignBountySettlement?.settled ? { campaignBountySettlement } : {}),
        ...(fixedCert ? { formalCert: fixedCert } : {}),
        ...(fixItSandboxTelemetry ? { sandboxTelemetry: fixItSandboxTelemetry } : {}),
        ...(computeCreditsAwarded !== undefined ? { computeCreditsAwarded } : {}),
        ...(updatedCreditBalance !== undefined ? { creditBalance: updatedCreditBalance } : {}),
        ...(previewMInit !== undefined ? { updatedMInit: previewMInit } : {}),
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to process RLHF arena request") });
    }
  });

  return router;
}
