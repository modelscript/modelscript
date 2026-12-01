// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Crowd-Sourced Engineering RLHF Arena & Relational Hypergraph Annotation API.
 *
 * Thin coordinator mounting the 3 RLHF Arena domain sub-routers:
 *   - `challenges-and-queue`: queue polling, challenge CRUD, skip/flag, and formal-gated annotations
 *   - `adjudication-and-campaigns`: adjudication, domain stewards RBAC, campaigns, leaderboard, and reputation
 *   - `exports`: `dataset-posttrain` DPO/SFT/hypergraph export and `modelscript.sft-qa-pack.v1` export
 */

import type { SandboxedRolloutExecutor } from "@modelscript/runtime";
import type { Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../database.js";
import { adjudicationAndCampaignsRouter } from "./rlhf-arena/adjudication-and-campaigns.js";
import {
  computeBlindPresentationOrder,
  computeChallengePriorityScore,
  ensureAnnotationCampaignSchema,
  evaluateFormalGatesForCandidate,
  evaluateSetAwareConsensus,
  passesAllFormalGates,
  rlhfSandboxExecutor,
  slugifyCampaignTitle,
  type CampaignDbRow,
  type ChallengeDbRow,
  type ConsensusEvaluationResult,
  type ConsensusStatus,
  type RlhfSandboxTelemetry,
  type SetDominanceSummary,
} from "./rlhf-arena/arena-helpers.js";
import { challengesAndQueueRouter } from "./rlhf-arena/challenges-and-queue.js";
import { rlhfExportsRouter } from "./rlhf-arena/exports.js";

export type {
  CampaignDbRow,
  ChallengeDbRow,
  ConsensusEvaluationResult,
  ConsensusStatus,
  RlhfSandboxTelemetry,
  SetDominanceSummary,
};

export {
  computeBlindPresentationOrder,
  computeChallengePriorityScore,
  ensureAnnotationCampaignSchema,
  evaluateFormalGatesForCandidate,
  evaluateSetAwareConsensus,
  passesAllFormalGates,
  rlhfSandboxExecutor,
  slugifyCampaignTitle,
};

export function rlhfArenaRouter(
  database: LibraryDatabase,
  options?: { sandboxExecutor?: SandboxedRolloutExecutor | undefined },
): Router {
  const router = createRouter();
  const sandboxExecutor = options?.sandboxExecutor ?? rlhfSandboxExecutor;

  // Ensure Migration 0012 tables & columns exist idempotently
  database.rlhfArena.ensureAnnotationCampaignSchema();

  router.use("/", challengesAndQueueRouter(database, sandboxExecutor));
  router.use("/", adjudicationAndCampaignsRouter(database));
  router.use("/", rlhfExportsRouter(database));

  return router;
}
