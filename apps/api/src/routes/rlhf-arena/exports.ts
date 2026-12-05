// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * RLHF Arena Post-Training Dataset & SFT Q&A Pack Export Routes.
 */

import { compileRelationalHypergraph } from "@modelscript/ml";
import {
  type AiGovernancePolicy,
  type FormalCertificateSummary,
  type HypergraphTokenOverride,
} from "@modelscript/runtime";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../../database.js";
import { optionalAuth } from "../../middleware/auth-middleware.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { DEFAULT_AI_GOVERNANCE, passesAllFormalGates, safeJsonParse } from "./arena-helpers.js";

export function rlhfExportsRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/rlhf/export/dataset-posttrain
   * Exports consensus-verified DPO preferences, SFT Fix-It patches, and 4-column hypergraph
   * overrides as a reproducible `dataset-posttrain` package snapshot (respecting aiGovernance).
   */
  router.get("/export/dataset-posttrain", optionalAuth, (req: Request, res: Response) => {
    try {
      const dialect = typeof req.query["dialect"] === "string" ? req.query["dialect"].trim().toLowerCase() : undefined;
      const format = req.query["format"] === "jsonl" ? "jsonl" : "json";

      const challengeRows = database.rlhfArena.listChallengesForDatasetExport(dialect);

      const records: Record<string, unknown>[] = [];
      for (const { challenge: ch, candidates: cands, annotations: anns } of challengeRows) {
        if (ch.is_honeypot === 1) continue;
        const gov = safeJsonParse<AiGovernancePolicy>(ch.ai_governance_json, { ...DEFAULT_AI_GOVERNANCE });
        if (!gov.allowPosttrain || gov.tenantScope !== "public") continue;

        if (anns.length === 0 && ch.winning_candidate_id == null) continue;

        if (ch.challenge_type === "pairwise_arena" && cands.length >= 2) {
          const scores = new Map<number, number>();
          for (const a of anns) {
            if (a.preference_outcome === "candidate" && a.preferred_candidate_id != null) {
              scores.set(a.preferred_candidate_id, (scores.get(a.preferred_candidate_id) ?? 0) + a.weight);
            }
          }
          const ranked = [...cands].sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0));
          const explicitWinner =
            ch.winning_candidate_id != null ? cands.find((c) => c.id === ch.winning_candidate_id) : undefined;
          const chosen = explicitWinner ?? ranked[0]!;
          const rejected =
            ranked.find((c) => c.id !== chosen.id && c.id === ranked[ranked.length - 1]!.id) ??
            ranked.find((c) => c.id !== chosen.id)!;
          if (explicitWinner || (scores.get(chosen.id) ?? 0) > (scores.get(rejected.id) ?? 0)) {
            const chosenHg = compileRelationalHypergraph({
              source: chosen.code,
              uri: `dataset://rlhf/${ch.id}/chosen.${chosen.dialect}`,
              dialect: chosen.dialect,
            });
            records.push({
              kind: "dpo_preference",
              challengeId: ch.id,
              dialect: ch.dialect,
              prompt: ch.prompt,
              chosen: {
                code: chosen.code,
                formalCert: safeJsonParse(chosen.formal_cert_json, null),
                mInit: chosenHg.mInit,
                tokenIds: chosenHg.tokenIds,
                groupIds: chosenHg.groupIds,
                relTypeIds: chosenHg.relTypeIds,
                relSigns: chosenHg.relSigns,
              },
              rejected: {
                code: rejected.code,
                formalCert: safeJsonParse(rejected.formal_cert_json, null),
              },
              consensusWeight: Number((scores.get(chosen.id) ?? 0).toFixed(3)),
              consensusStatus: ch.consensus_status,
              annotationCount: anns.length,
            });
          }
        } else if (ch.challenge_type === "fix_it_bounty") {
          for (const a of anns) {
            if (!a.fixed_code) continue;
            const fixedHg = compileRelationalHypergraph({
              source: a.fixed_code,
              uri: `dataset://rlhf/${ch.id}/fix/${a.id}.${ch.dialect}`,
              dialect: ch.dialect,
            });
            records.push({
              kind: "sft_verified_fix",
              challengeId: ch.id,
              dialect: ch.dialect,
              prompt: ch.prompt,
              brokenSource: ch.source_code,
              verifiedFix: a.fixed_code,
              formalCert: safeJsonParse(a.fixed_formal_cert_json, null),
              mInit: fixedHg.mInit,
              tokenIds: fixedHg.tokenIds,
              groupIds: fixedHg.groupIds,
              relTypeIds: fixedHg.relTypeIds,
              relSigns: fixedHg.relSigns,
              annotatorWeight: a.weight,
            });
          }
        } else if (ch.challenge_type === "tolerance_labeling" && ch.source_code) {
          for (const a of anns) {
            const overrides = safeJsonParse<HypergraphTokenOverride[]>(a.hypergraph_overrides_json, []);
            if (overrides.length === 0) continue;
            const labeledHg = compileRelationalHypergraph({
              source: ch.source_code,
              uri: `dataset://rlhf/${ch.id}/tol/${a.id}.${ch.dialect}`,
              dialect: ch.dialect,
              overrides,
            });
            records.push({
              kind: "relational_hypergraph_annotation",
              challengeId: ch.id,
              dialect: ch.dialect,
              prompt: ch.prompt,
              source: ch.source_code,
              overrides,
              mInit: labeledHg.mInit,
              tokenIds: labeledHg.tokenIds,
              groupIds: labeledHg.groupIds,
              relTypeIds: labeledHg.relTypeIds,
              relSigns: labeledHg.relSigns,
              annotatorWeight: a.weight,
            });
          }
        }
      }

      if (format === "jsonl") {
        res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
        return res.send(records.map((r) => JSON.stringify(r)).join("\n"));
      }

      return res.json({
        manifest: {
          category: "dataset-posttrain",
          dialect: dialect ?? "polyglot",
          memoryBackend: "diskann",
          targetModelScale: "0.5B-1.5B",
          recordCount: records.length,
          exportedAtIso: new Date().toISOString(),
        },
        records,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to process RLHF arena request") });
    }
  });

  /**
   * GET /api/v1/rlhf/sft-pack
   * Exports verified engineering Q&A pairs from RLHF arena & Fix-It bounty records
   * in `modelscript.sft-qa-pack.v1` format for Browser WebGPU & Slurm SFT training.
   */
  router.get("/sft-pack", optionalAuth, (req: Request, res: Response) => {
    try {
      const verifiedOnlyRaw =
        typeof req.query["verifiedOnly"] === "string" ? req.query["verifiedOnly"].trim().toLowerCase() : "true";
      const verifiedOnly = verifiedOnlyRaw !== "false" && verifiedOnlyRaw !== "0";

      const minUpvotesRaw = typeof req.query["minUpvotes"] === "string" ? Number(req.query["minUpvotes"]) : 0;
      const minUpvotes = Number.isFinite(minUpvotesRaw) ? Math.max(0, Math.floor(minUpvotesRaw)) : 0;

      const rawDialect = typeof req.query["dialect"] === "string" ? req.query["dialect"].trim().toLowerCase() : "";
      const dialect = rawDialect && rawDialect !== "all" ? rawDialect : undefined;

      const limitRaw = typeof req.query["limit"] === "string" ? Number(req.query["limit"]) : 100;
      const limit = Number.isFinite(limitRaw) ? Math.max(1, Math.min(500, Math.floor(limitRaw))) : 100;

      const challengeRows = database.rlhfArena.listChallengesForSftPack(dialect);

      const examples: {
        id: string;
        question: string;
        answer: string;
        dialect: string;
        compilerVerified: boolean;
        upvotes: number;
      }[] = [];

      for (const { challenge: ch, candidates: cands, annotations: anns } of challengeRows) {
        if (ch.is_honeypot === 1) continue;
        const gov = safeJsonParse<AiGovernancePolicy>(ch.ai_governance_json, { ...DEFAULT_AI_GOVERNANCE });
        if (!gov.allowPosttrain || gov.tenantScope !== "public") continue;

        const postLikes = Math.max(0, Number(ch.post_like_count ?? 0) || 0);
        const question = ch.source_code && ch.source_code.trim() ? `${ch.prompt}\n\n${ch.source_code}` : ch.prompt;

        if (ch.challenge_type === "pairwise_arena" && cands.length > 0) {
          const scores = new Map<number, number>();
          const voteCounts = new Map<number, number>();
          for (const a of anns) {
            if (a.preference_outcome === "candidate" && a.preferred_candidate_id != null) {
              const w = typeof a.weight === "number" && Number.isFinite(a.weight) && a.weight > 0 ? a.weight : 1.0;
              scores.set(a.preferred_candidate_id, (scores.get(a.preferred_candidate_id) ?? 0) + w);
              voteCounts.set(a.preferred_candidate_id, (voteCounts.get(a.preferred_candidate_id) ?? 0) + 1);
            }
          }

          const ranked = [...cands].sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0));
          const explicitWinner =
            ch.winning_candidate_id != null ? cands.find((c) => c.id === ch.winning_candidate_id) : undefined;
          const top = ranked[0]!;
          const runnerUp = ranked[1];
          const hasWinningVotes =
            (scores.get(top.id) ?? 0) > 0 && (!runnerUp || (scores.get(top.id) ?? 0) > (scores.get(runnerUp.id) ?? 0));
          const chosen = explicitWinner ?? (hasWinningVotes ? top : undefined);

          if (chosen && chosen.code.trim().length > 0) {
            const cert = safeJsonParse<FormalCertificateSummary | null>(chosen.formal_cert_json, null);
            const compilerVerified = passesAllFormalGates(cert);
            const upvotes = postLikes + (voteCounts.get(chosen.id) ?? 0);
            const exampleDialect = (chosen.dialect || ch.dialect || "modelica").trim().toLowerCase();
            if (
              (!verifiedOnly || compilerVerified) &&
              upvotes >= minUpvotes &&
              (!dialect || exampleDialect === dialect)
            ) {
              examples.push({
                id: `rlhf:${ch.id}:cand:${chosen.id}`,
                question,
                answer: chosen.code,
                dialect: exampleDialect,
                compilerVerified,
                upvotes,
              });
            }
          }
        } else if (ch.challenge_type === "fix_it_bounty") {
          for (const a of anns) {
            if (!a.fixed_code || !a.fixed_code.trim()) continue;
            const cert = safeJsonParse<FormalCertificateSummary | null>(a.fixed_formal_cert_json, null);
            const compilerVerified = passesAllFormalGates(cert);
            const upvotes = postLikes;
            const exampleDialect = (ch.dialect || "modelica").trim().toLowerCase();
            if (
              (!verifiedOnly || compilerVerified) &&
              upvotes >= minUpvotes &&
              (!dialect || exampleDialect === dialect)
            ) {
              examples.push({
                id: `rlhf:${ch.id}:fix:${a.id}`,
                question,
                answer: a.fixed_code,
                dialect: exampleDialect,
                compilerVerified,
                upvotes,
              });
            }
          }
        }
      }

      examples.sort((a, b) => {
        if (b.upvotes !== a.upvotes) return b.upvotes - a.upvotes;
        return a.id.localeCompare(b.id);
      });
      const sliced = examples.slice(0, limit);

      return res.json({
        schema: "modelscript.sft-qa-pack.v1",
        count: sliced.length,
        examples: sliced,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to export SFT Q&A pack") });
    }
  });

  return router;
}
