// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLHF Arena Adjudication, Domain Stewards, Annotation Campaigns, Leaderboard & Reputation Routes.
 */

import type { FormalCertificateSummary } from "@modelscript/runtime";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { settleCampaignBounty } from "../../services/provenance-attribution.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  evaluateSetAwareConsensus,
  isAdminUser,
  parseOptionalPositiveInt,
  safeJsonParse,
  slugifyCampaignTitle,
  VALID_CAMPAIGN_CHALLENGE_TYPES,
  VALID_CAMPAIGN_STATUSES,
} from "./arena-helpers.js";

export function adjudicationAndCampaignsRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/rlhf/adjudication
   * Lists tied/split or formal-conflict challenges awaiting reviewer adjudication.
   */
  router.get("/adjudication", optionalAuth, (req: Request, res: Response) => {
    try {
      const dialect = typeof req.query["dialect"] === "string" ? req.query["dialect"].trim().toLowerCase() : undefined;
      const campaignId = parseOptionalPositiveInt(req.query["campaignId"]);
      const limit = Math.min(100, Math.max(1, Number(req.query["limit"] ?? 50) || 50));

      const rows = database.rlhfArena.listAdjudicationChallenges({
        dialect,
        campaignId,
        limit,
      });

      const items = rows.map(({ challenge: row, candidates: candRows, annotations: annRows }) => {
        const weightedVotes = new Map<number, number>();
        const voteCounts = new Map<number, number>();
        let tieWeight = 0;
        let bothBadWeight = 0;
        for (const a of annRows) {
          if (a.preference_outcome === "tie") {
            tieWeight += a.weight;
          } else if (a.preference_outcome === "both_bad") {
            bothBadWeight += a.weight;
          } else if (a.preferred_candidate_id != null) {
            weightedVotes.set(a.preferred_candidate_id, (weightedVotes.get(a.preferred_candidate_id) ?? 0) + a.weight);
            voteCounts.set(a.preferred_candidate_id, (voteCounts.get(a.preferred_candidate_id) ?? 0) + 1);
          }
        }

        const consensusSummary = evaluateSetAwareConsensus({
          challenge: row,
          candidates: candRows,
          annotations: annRows,
          consensusMinVotes: Math.max(1, annRows.length),
          agreementThreshold: 0.75,
        });

        const candidates = candRows.map((cand) => ({
          id: cand.id,
          label: cand.label,
          code: cand.code,
          dialect: cand.dialect,
          artifactId: cand.artifact_id,
          mInit: cand.m_init,
          tokenCount: cand.token_count,
          formalCert: safeJsonParse<FormalCertificateSummary | null>(cand.formal_cert_json, null),
          weightedVotes: Number((weightedVotes.get(cand.id) ?? 0).toFixed(3)),
          voteCount: voteCounts.get(cand.id) ?? 0,
        }));

        return {
          id: row.id,
          campaignId: row.campaign_id,
          challengeType: row.challenge_type,
          dialect: row.dialect,
          title: row.title,
          prompt: row.prompt,
          deltaTTrigger: row.delta_t_trigger,
          priorityScore: row.priority_score,
          status: row.status,
          consensusStatus: row.consensus_status,
          skipCount: row.skip_count,
          flagCount: row.flag_count,
          candidates,
          voteSummary: {
            totalAnnotations: annRows.length,
            tieWeight: Number(tieWeight.toFixed(3)),
            bothBadWeight: Number(bothBadWeight.toFixed(3)),
            agreementRatio: consensusSummary.agreementRatio,
            setDominance: consensusSummary.setDominance,
          },
          createdAt: row.created_at,
          updatedAt: row.updated_at,
        };
      });

      return res.json({ challenges: items, total: items.length });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to list adjudication queue") });
    }
  });

  /**
   * POST /api/v1/rlhf/challenges/:id/adjudicate
   * Records a reviewer's binding adjudication decision (`winningCandidateId` + `adjudicationNotes`),
   * transitioning `consensus_status = 'adjudicated'`.
   */
  router.post("/challenges/:id/adjudicate", requireAuth, (req: Request, res: Response) => {
    try {
      const challengeId = Number(req.params["id"]);
      if (!Number.isInteger(challengeId) || challengeId <= 0) {
        return res.status(400).json({ error: "Invalid challenge ID." });
      }

      const challenge = database.rlhfArena.getChallengeById(challengeId);
      if (!challenge) {
        return res.status(404).json({ error: "RLHF challenge not found." });
      }

      // Enforce domain_steward_roles RBAC when stewards are configured or in production
      if (!isAdminUser(req.user)) {
        const stewardCheck = database.rlhfArena.getStewardAdjudicationCheck(req.user!.id, challenge.dialect);
        if (stewardCheck) {
          if (stewardCheck.hasConfiguredStewards || process.env["NODE_ENV"] === "production") {
            if (!stewardCheck.hasCallerRole && challenge.created_by !== req.user!.id) {
              return res.status(403).json({
                error: `Domain reviewer or steward role is required to adjudicate '${challenge.dialect}' challenges.`,
              });
            }
          }
        }
      }

      const body = (req.body ?? {}) as {
        winningCandidateId?: number | null | undefined;
        adjudicationNotes?: string | undefined;
        notes?: string | undefined;
        resolution?: "winner" | "archive" | "both_bad" | undefined;
      };

      const resolution = body.resolution ?? "winner";
      const adjudicationNotes =
        typeof body.adjudicationNotes === "string"
          ? body.adjudicationNotes.trim().slice(0, 2000)
          : typeof body.notes === "string"
            ? body.notes.trim().slice(0, 2000)
            : "";

      let winningCandidateId: number | null = null;
      if (resolution === "winner" && challenge.challenge_type === "pairwise_arena") {
        const parsedWinner = Number(body.winningCandidateId);
        if (!Number.isInteger(parsedWinner) || parsedWinner <= 0) {
          return res.status(400).json({ error: "winningCandidateId is required to adjudicate a pairwise challenge." });
        }
        if (!database.rlhfArena.candidateBelongsToChallenge(parsedWinner, challengeId)) {
          return res.status(400).json({ error: "winningCandidateId does not belong to this challenge." });
        }
        winningCandidateId = parsedWinner;
      } else if (body.winningCandidateId != null) {
        const parsedWinner = Number(body.winningCandidateId);
        if (Number.isInteger(parsedWinner) && parsedWinner > 0) {
          if (!database.rlhfArena.candidateBelongsToChallenge(parsedWinner, challengeId)) {
            return res.status(400).json({ error: "winningCandidateId does not belong to this challenge." });
          }
          winningCandidateId = parsedWinner;
        }
      }

      const nextStatus = resolution === "archive" || resolution === "both_bad" ? "archived" : "resolved";
      database.rlhfArena.adjudicateChallenge({
        challengeId,
        winningCandidateId,
        adjudicatedBy: req.user!.id,
        adjudicationNotes,
        nextStatus,
      });

      let campaignBountySettlement: { settled: boolean; totalPointsAwarded: number; recipients: number } | undefined;
      if (nextStatus === "resolved") {
        try {
          campaignBountySettlement = settleCampaignBounty(database, challengeId, winningCandidateId);
        } catch {
          // Non-fatal bounty settlement
        }
      }

      return res.json({
        success: true,
        challengeId,
        consensusStatus: "adjudicated",
        status: nextStatus,
        winningCandidateId,
        adjudicatedBy: req.user!.id,
        adjudicationNotes,
        ...(campaignBountySettlement?.settled ? { campaignBountySettlement } : {}),
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to adjudicate RLHF challenge") });
    }
  });

  /**
   * GET /api/v1/rlhf/stewards
   * Lists domain steward/reviewer/release_manager RBAC assignments.
   */
  router.get("/stewards", optionalAuth, (req: Request, res: Response) => {
    try {
      const domain = typeof req.query["domain"] === "string" ? req.query["domain"].trim().toLowerCase() : undefined;
      const rows = database.rlhfArena.listStewardRoles(domain);
      return res.json({ stewards: rows, total: rows.length });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to list domain steward roles") });
    }
  });

  /**
   * POST /api/v1/rlhf/stewards
   * Grants a domain steward/reviewer/release_manager role (admin-only).
   */
  router.post("/stewards", requireAuth, (req: Request, res: Response) => {
    try {
      if (!isAdminUser(req.user)) {
        return res.status(403).json({ error: "Administrator privileges required to grant domain steward roles." });
      }
      const body = (req.body ?? {}) as { userId?: number; domain?: string; role?: string };
      const targetUserId = Number(body.userId);
      const domain = typeof body.domain === "string" && body.domain.trim() ? body.domain.trim().toLowerCase() : "*";
      const role = typeof body.role === "string" ? body.role.trim() : "reviewer";
      if (!Number.isInteger(targetUserId) || targetUserId <= 0) {
        return res.status(400).json({ error: "Valid userId is required." });
      }
      if (!["reviewer", "steward", "release_manager"].includes(role)) {
        return res.status(400).json({ error: "role must be reviewer, steward, or release_manager." });
      }
      database.rlhfArena.grantStewardRole(targetUserId, domain, role, req.user!.id);
      return res.status(201).json({ success: true, userId: targetUserId, domain, role });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to grant domain steward role") });
    }
  });

  /**
   * GET /api/v1/rlhf/campaigns
   * Lists annotation campaigns with live progress metrics.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/rlhf",
      path: "/campaigns",
      summary: "List RLHF annotation campaigns",
      tags: ["rlhf"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          status: { type: "string", description: "Filter by campaign status." },
          dialect: { type: "string", description: "Filter by engineering dialect." },
          limit: { type: "number", description: "Maximum number of campaigns to return (1-100)." },
        },
      } as const,
      responses: {
        200: {
          description: "List of RLHF annotation campaigns",
          schema: {
            type: "object",
            properties: {
              campaigns: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    slug: { type: "string", required: true },
                    title: { type: "string", required: true },
                    description: { type: "string", required: true },
                    dialect: { type: "string", required: true },
                    challengeType: { type: "string", required: true },
                    targetAnnotations: { type: "number", required: true },
                    completedAnnotations: { type: "number", required: true },
                    consensusMinVotes: { type: "number", required: true },
                    consensusAgreementThreshold: { type: "number", required: true },
                    bountyPoints: { type: "number", required: true },
                    status: { type: "string", required: true },
                    createdBy: { type: "number", required: true, nullable: true },
                    challengeCount: { type: "number", required: true },
                    resolvedChallengeCount: { type: "number", required: true },
                    needsAdjudicationCount: { type: "number", required: true },
                    progressPct: { type: "number", required: true },
                    createdAt: { type: "string", required: true },
                    updatedAt: { type: "string", required: true },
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
        const status = typeof query.status === "string" ? query.status.trim() : undefined;
        const dialect = typeof query.dialect === "string" ? query.dialect.trim().toLowerCase() : undefined;
        const limit = Math.min(100, Math.max(1, Number(query.limit ?? 50) || 50));

        const rows = database.rlhfArena.listCampaignsWithCounts({
          status,
          dialect,
          limit,
        });

        const campaigns = rows.map((r) => ({
          id: r.id,
          slug: r.slug,
          title: r.title,
          description: r.description,
          dialect: r.dialect,
          challengeType: r.challenge_type,
          targetAnnotations: r.target_annotations,
          completedAnnotations: r.completed_annotations,
          consensusMinVotes: r.consensus_min_votes,
          consensusAgreementThreshold: r.consensus_agreement_threshold,
          bountyPoints: r.bounty_points,
          status: r.status,
          createdBy: r.created_by,
          challengeCount: r.challenge_count,
          resolvedChallengeCount: r.resolved_challenge_count,
          needsAdjudicationCount: r.needs_adjudication_count,
          progressPct:
            r.target_annotations > 0
              ? Math.min(100, Number(((r.completed_annotations / r.target_annotations) * 100).toFixed(1)))
              : 0,
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        }));

        send(200, { campaigns, total: campaigns.length });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list RLHF campaigns") });
      }
    },
  );

  /**
   * POST /api/v1/rlhf/campaigns
   * Creates a structured RLHF annotation campaign sprint.
   */
  router.post("/campaigns", requireAuth, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        slug?: unknown;
        title?: unknown;
        description?: unknown;
        dialect?: unknown;
        challengeType?: unknown;
        targetAnnotations?: unknown;
        consensusMinVotes?: unknown;
        consensusAgreementThreshold?: unknown;
        bountyPoints?: unknown;
        status?: unknown;
      };

      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title) {
        return res.status(400).json({ error: "Campaign title is required." });
      }

      const rawSlug = typeof body.slug === "string" && body.slug.trim() ? body.slug.trim() : title;
      const slug = slugifyCampaignTitle(rawSlug);
      const description = typeof body.description === "string" ? body.description.trim().slice(0, 2000) : "";
      const dialect =
        typeof body.dialect === "string" && body.dialect.trim() ? body.dialect.trim().toLowerCase() : "polyglot";
      const challengeType =
        typeof body.challengeType === "string" && VALID_CAMPAIGN_CHALLENGE_TYPES.has(body.challengeType.trim())
          ? body.challengeType.trim()
          : "pairwise_arena";
      const status =
        typeof body.status === "string" && VALID_CAMPAIGN_STATUSES.has(body.status.trim())
          ? body.status.trim()
          : "active";

      const targetAnnotations =
        typeof body.targetAnnotations === "number" &&
        Number.isFinite(body.targetAnnotations) &&
        body.targetAnnotations >= 1
          ? Math.floor(body.targetAnnotations)
          : 50;
      const consensusMinVotes =
        typeof body.consensusMinVotes === "number" &&
        Number.isFinite(body.consensusMinVotes) &&
        body.consensusMinVotes >= 1
          ? Math.floor(body.consensusMinVotes)
          : 3;
      const consensusAgreementThreshold =
        typeof body.consensusAgreementThreshold === "number" &&
        Number.isFinite(body.consensusAgreementThreshold) &&
        body.consensusAgreementThreshold > 0 &&
        body.consensusAgreementThreshold <= 1
          ? body.consensusAgreementThreshold
          : 0.75;
      const bountyPoints =
        typeof body.bountyPoints === "number" && Number.isFinite(body.bountyPoints) && body.bountyPoints >= 0
          ? Math.floor(body.bountyPoints)
          : 10;

      if (database.rlhfArena.getCampaignIdBySlug(slug) !== undefined) {
        return res.status(409).json({ error: `Campaign with slug '${slug}' already exists.` });
      }

      const created = database.rlhfArena.createCampaign({
        slug,
        title,
        description,
        dialect,
        challengeType,
        targetAnnotations,
        consensusMinVotes,
        consensusAgreementThreshold,
        bountyPoints,
        status,
        createdBy: req.user!.id,
      });

      const campaign = {
        id: created.id,
        slug: created.slug,
        title: created.title,
        description: created.description,
        dialect: created.dialect,
        challengeType: created.challenge_type,
        targetAnnotations: created.target_annotations,
        completedAnnotations: created.completed_annotations,
        consensusMinVotes: created.consensus_min_votes,
        consensusAgreementThreshold: created.consensus_agreement_threshold,
        bountyPoints: created.bounty_points,
        status: created.status,
        createdBy: created.created_by,
        createdAt: created.created_at,
        updatedAt: created.updated_at,
      };

      return res.status(201).json({ id: created.id, campaign });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to create RLHF campaign") });
    }
  });

  /**
   * GET /api/v1/rlhf/leaderboard
   * Annotator leaderboard ranked by domain `trust_score`, `verified_fixes`, `total_annotations`, and honeypot accuracy.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/rlhf",
      path: "/leaderboard",
      summary: "Get RLHF annotator leaderboard",
      tags: ["rlhf"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          domain: { type: "string", description: "Filter leaderboard by domain (or 'all')." },
          dialect: { type: "string", description: "Alias for domain filter." },
          limit: { type: "number", description: "Maximum number of entries to return (1-100)." },
        },
      } as const,
      responses: {
        200: {
          description: "Ranked RLHF annotator leaderboard",
          schema: {
            type: "object",
            properties: {
              domain: { type: "string", required: true },
              leaderboard: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    rank: { type: "number", required: true },
                    userId: { type: "number", required: true },
                    username: { type: "string", required: true },
                    displayName: { type: "string", required: true },
                    domain: { type: "string", required: true },
                    trustScore: { type: "number", required: true },
                    verifiedFixes: { type: "number", required: true },
                    totalAnnotations: { type: "number", required: true },
                    honeypotHits: { type: "number", required: true },
                    honeypotMisses: { type: "number", required: true },
                    honeypotAccuracy: { type: "number", required: true, nullable: true },
                    score: { type: "number", required: true },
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
        const rawDomain =
          typeof query.domain === "string"
            ? query.domain.trim().toLowerCase()
            : typeof query.dialect === "string"
              ? query.dialect.trim().toLowerCase()
              : undefined;
        const domain = rawDomain && rawDomain !== "all" ? rawDomain : undefined;
        const limit = Math.min(100, Math.max(1, Number(query.limit ?? 50) || 50));

        const rawRows = database.rlhfArena.getLeaderboardRawRows(domain);

        const ranked = rawRows
          .map((r) => {
            const honeypotTotal = r.honeypot_hits + r.honeypot_misses;
            const honeypotAccuracy = honeypotTotal > 0 ? Number((r.honeypot_hits / honeypotTotal).toFixed(4)) : null;
            const trustScore = Number(Number(r.trust_score).toFixed(4));
            const compositeScore = Number(
              (
                trustScore * 100 +
                r.verified_fixes * 25 +
                r.total_annotations * 2 +
                (honeypotAccuracy ?? 0) * 50
              ).toFixed(2),
            );
            return {
              userId: r.user_id,
              username: r.username,
              displayName: r.display_name ?? r.username,
              domain: r.domain,
              trustScore,
              verifiedFixes: r.verified_fixes,
              totalAnnotations: r.total_annotations,
              honeypotHits: r.honeypot_hits,
              honeypotMisses: r.honeypot_misses,
              honeypotAccuracy,
              score: compositeScore,
            };
          })
          .sort((a, b) => {
            if (b.trustScore !== a.trustScore) return b.trustScore - a.trustScore;
            if (b.verifiedFixes !== a.verifiedFixes) return b.verifiedFixes - a.verifiedFixes;
            const accA = a.honeypotAccuracy ?? -1;
            const accB = b.honeypotAccuracy ?? -1;
            if (accB !== accA) return accB - accA;
            if (b.totalAnnotations !== a.totalAnnotations) return b.totalAnnotations - a.totalAnnotations;
            return a.userId - b.userId;
          })
          .slice(0, limit)
          .map((entry, idx) => ({
            rank: idx + 1,
            ...entry,
          }));

        send(200, {
          domain: domain ?? "all",
          leaderboard: ranked,
          total: ranked.length,
        });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to compute annotator leaderboard") });
      }
    },
  );

  /**
   * GET /api/v1/rlhf/reputation/me
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/rlhf",
      path: "/reputation/me",
      summary: "Get current user's RLHF annotator reputation",
      tags: ["rlhf"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Annotator reputation records for the authenticated user",
          schema: {
            type: "object",
            properties: {
              reputation: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    user_id: { type: "number", required: true },
                    domain: { type: "string", required: true },
                    trust_score: { type: "number", required: true },
                    total_annotations: { type: "number", required: true },
                    honeypot_hits: { type: "number", required: true },
                    honeypot_misses: { type: "number", required: true },
                    verified_fixes: { type: "number", required: true },
                    updated_at: { type: "string", required: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        const rows = database.rlhfArena.listReputationByUser(req.user!.id);
        send(200, { reputation: rows });
      } catch (err) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to process RLHF arena request") });
      }
    },
  );

  return router;
}
