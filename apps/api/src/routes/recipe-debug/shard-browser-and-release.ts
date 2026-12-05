// SPDX-License-Identifier: AGPL-3.0-or-later

import { compileRelationalHypergraph } from "@modelscript/ml";
import { type AiGovernancePolicy, type FormalCertificateSummary, type RlhfChallengeType } from "@modelscript/runtime";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import crypto from "node:crypto";
import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { compileDatasetShards, type RawDatasetFileInput } from "../../services/dataset-compiler.js";
import {
  getDefaultDatasetSigningKeyPair,
  signDatasetManifestEd25519,
  type DatasetManifestPayload,
} from "../../services/federated-diskann.js";
import { publicErrorMessage } from "../../util/http-error.js";
import {
  computeChallengePriorityScore,
  ensureAnnotationCampaignSchema,
  evaluateFormalGatesForCandidate,
  passesAllFormalGates,
  slugifyCampaignTitle,
} from "../rlhf-arena.js";
import {
  mapPatchRow,
  normalizeExampleInputs,
  parseJsonSafe,
  readShardJsonlRows,
  resolveExistingShardFilePath,
  resolveMlStorageDir,
  type BrowsableShardRow,
} from "./recipe-helpers.js";

function isAdminOrSteward(database: LibraryDatabase, req: Request, domain?: string): boolean {
  const user = req.user;
  if (!user) return false;
  if (user.role === "admin" || user.accountType === "admin" || user.account_type === "admin") {
    return true;
  }
  try {
    const roles = database.rlhfArena.listStewardRoles(domain);
    return roles.some((r) => r.user_id === user.id && (r.role === "steward" || r.role === "release_manager"));
  } catch {
    return false;
  }
}

export function shardBrowserAndReleaseRouter(database: LibraryDatabase, storageDir?: string): Router {
  const router = createRouter();

  /**
   * POST /api/v1/recipes/browse-shard
   * Paginated columnar shard browser reading a compiled shard (by `shardId` + `storageDir`)
   * OR inline `examples[]`, joining active `dataset_overlay_patches`, applying server-side
   * filters (`dialect`, `mMin`, `mMax`, `gatePassed`, `quarantined`, `search`) and sorting
   * (`m_init_desc`, `m_init_asc`, `tokens_desc`).
   */
  router.post("/browse-shard", optionalAuth, (req: Request, res: Response) => {
    try {
      const body = (req.body ?? {}) as {
        shardId?: unknown;
        recipeName?: unknown;
        examples?: unknown;
        filters?:
          | {
              dialect?: unknown;
              mMin?: unknown;
              mMax?: unknown;
              gatePassed?: unknown;
              quarantined?: unknown;
              search?: unknown;
            }
          | undefined;
        dialect?: unknown;
        mMin?: unknown;
        mMax?: unknown;
        gatePassed?: unknown;
        quarantined?: unknown;
        search?: unknown;
        sort?: unknown;
        page?: unknown;
        pageSize?: unknown;
      };

      const shardId = typeof body.shardId === "string" && body.shardId.trim() ? body.shardId.trim() : undefined;
      let resolvedRecipeName =
        typeof body.recipeName === "string" && body.recipeName.trim() ? body.recipeName.trim() : undefined;

      const rawRows: BrowsableShardRow[] = [];

      if (shardId) {
        const shardRow = database.recipeDebug.getCompiledDatasetShardById(shardId);
        if (!shardRow) {
          return res.status(404).json({ error: `Compiled shard '${shardId}' not found.` });
        }
        if (!resolvedRecipeName) {
          resolvedRecipeName = shardRow.recipe_name;
        }

        const shardFilePath = resolveExistingShardFilePath(database, shardRow.storage_path, storageDir);
        if (!shardFilePath) {
          return res.status(404).json({
            error: `Shard file for '${shardId}' could not be located on disk (${shardRow.storage_path}).`,
          });
        }

        rawRows.push(...readShardJsonlRows(shardId, shardRow.dialect, shardFilePath));
      } else if (Array.isArray(body.examples)) {
        const examples = normalizeExampleInputs(body.examples);
        if (!examples) {
          return res.status(400).json({ error: "examples must be an array of { uri, dialect, source } objects." });
        }
        for (const ex of examples) {
          const cert = evaluateFormalGatesForCandidate(ex.source, ex.dialect);
          const hg = compileRelationalHypergraph({
            source: ex.source,
            uri: ex.uri,
            dialect: ex.dialect,
            formalCert: cert,
          });
          const gatePassed = passesAllFormalGates(cert);
          rawRows.push({
            exampleId: ex.exampleId ?? hg.exampleId,
            uri: ex.uri,
            dialect: ex.dialect,
            mInit: hg.mInit,
            tokenCount: hg.tokenIds.length,
            groupCount: hg.groups.length,
            formalCert: {
              gate1GlrSyntax: cert.gate1GlrSyntax,
              gate2QudvUnits: cert.gate2QudvUnits,
              gate3SmtFeasibility: cert.gate3SmtFeasibility,
              gate4DaeBalance: cert.gate4DaeBalance,
              ...(cert.cadClearance !== undefined ? { cadClearance: cert.cadClearance } : {}),
              diagnostics: cert.diagnostics,
            },
            gatePassed,
            quarantined: false,
            hasSourcePatch: false,
            hasHypergraphOverride: false,
            activePatches: [],
            source: ex.source,
          });
        }
      } else {
        return res.status(400).json({ error: "Either 'shardId' or inline 'examples[]' is required." });
      }

      // Join active dataset_overlay_patches (matching by example_id or uri)
      const patchRows = database.recipeDebug.listOverlayPatches(
        resolvedRecipeName ? { recipeName: resolvedRecipeName } : undefined,
      );

      const patchesByKey = new Map<string, ReturnType<typeof mapPatchRow>[]>();
      for (const p of patchRows) {
        const mapped = mapPatchRow(p);
        const list = patchesByKey.get(p.example_id) ?? [];
        list.push(mapped);
        patchesByKey.set(p.example_id, list);
      }

      for (const row of rawRows) {
        const byId = patchesByKey.get(row.exampleId) ?? [];
        const byUri = row.uri !== row.exampleId ? (patchesByKey.get(row.uri) ?? []) : [];
        const seenPatchIds = new Set<number>();
        const merged: ReturnType<typeof mapPatchRow>[] = [];
        for (const p of [...byId, ...byUri]) {
          if (!seenPatchIds.has(p.id)) {
            seenPatchIds.add(p.id);
            merged.push(p);
          }
        }
        row.activePatches = merged;
        row.quarantined = merged.some((p) => p.action === "quarantine");
        row.hasSourcePatch = merged.some((p) => p.action === "patch_source");
        row.hasHypergraphOverride = merged.some((p) => p.action === "hypergraph_override");
      }

      // Extract filters (supporting both nested `body.filters` and top-level fields)
      const f = body.filters ?? {};
      const rawDialect = f.dialect ?? body.dialect;
      const filterDialect =
        typeof rawDialect === "string" && rawDialect.trim() && rawDialect.trim().toLowerCase() !== "all"
          ? rawDialect.trim().toLowerCase()
          : undefined;
      const rawMMin = f.mMin ?? body.mMin;
      const filterMMin = typeof rawMMin === "number" && Number.isFinite(rawMMin) ? rawMMin : undefined;
      const rawMMax = f.mMax ?? body.mMax;
      const filterMMax = typeof rawMMax === "number" && Number.isFinite(rawMMax) ? rawMMax : undefined;
      const rawGatePassed = f.gatePassed ?? body.gatePassed;
      const filterGatePassed = typeof rawGatePassed === "boolean" ? rawGatePassed : undefined;
      const rawQuarantined = f.quarantined ?? body.quarantined;
      const filterQuarantined = typeof rawQuarantined === "boolean" ? rawQuarantined : undefined;
      const rawSearch = f.search ?? body.search;
      const filterSearch =
        typeof rawSearch === "string" && rawSearch.trim() ? rawSearch.trim().toLowerCase() : undefined;

      const filtered = rawRows.filter((row) => {
        if (filterDialect && row.dialect.toLowerCase() !== filterDialect) return false;
        if (filterMMin !== undefined && row.mInit < filterMMin) return false;
        if (filterMMax !== undefined && row.mInit > filterMMax) return false;
        if (filterGatePassed !== undefined && row.gatePassed !== filterGatePassed) return false;
        if (filterQuarantined !== undefined && row.quarantined !== filterQuarantined) return false;
        if (filterSearch) {
          const hay = [row.exampleId, row.uri, row.dialect, row.source ?? "", ...row.activePatches.map((p) => p.reason)]
            .join(" ")
            .toLowerCase();
          if (!hay.includes(filterSearch)) return false;
        }
        return true;
      });

      const sort =
        typeof body.sort === "string" &&
        ["m_init_desc", "m_init_asc", "tokens_desc", "tokens_asc", "uri_asc"].includes(body.sort)
          ? body.sort
          : "m_init_desc";

      filtered.sort((a, b) => {
        switch (sort) {
          case "m_init_asc":
            return a.mInit - b.mInit || a.tokenCount - b.tokenCount || a.uri.localeCompare(b.uri);
          case "tokens_desc":
            return b.tokenCount - a.tokenCount || b.mInit - a.mInit || a.uri.localeCompare(b.uri);
          case "tokens_asc":
            return a.tokenCount - b.tokenCount || a.mInit - b.mInit || a.uri.localeCompare(b.uri);
          case "uri_asc":
            return a.uri.localeCompare(b.uri);
          case "m_init_desc":
          default:
            return b.mInit - a.mInit || b.tokenCount - a.tokenCount || a.uri.localeCompare(b.uri);
        }
      });

      const page = Math.max(1, Math.floor(Number(body.page ?? 1) || 1));
      const pageSize = Math.min(200, Math.max(1, Math.floor(Number(body.pageSize ?? 25) || 25)));
      const total = filtered.length;
      const totalPages = Math.max(1, Math.ceil(total / pageSize));
      const start = (page - 1) * pageSize;
      const rows = filtered.slice(start, start + pageSize);

      return res.json({
        ...(shardId ? { shardId } : {}),
        ...(resolvedRecipeName ? { recipeName: resolvedRecipeName } : {}),
        total,
        page,
        pageSize,
        totalPages,
        sort,
        rows,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to browse dataset shard") });
    }
  });

  /**
   * POST /api/v1/recipes/bulk-action
   * Executes bulk operations over selected dataset examples:
   *   - `action: "quarantine"`: bulk inserts immutable `quarantine` rows into `dataset_overlay_patches`
   *   - `action: "spawn_campaign"`: creates an `rlhf_campaigns` sprint + `rlhf_challenges` for every selected failing example
   */
  router.post("/bulk-action", requireAuth, (req: Request, res: Response) => {
    try {
      if (!isAdminOrSteward(database, req)) {
        return res.status(403).json({
          error: "Forbidden: administrator or domain steward role is required for recipe bulk actions.",
        });
      }
      const body = (req.body ?? {}) as {
        action?: unknown;
        recipeName?: unknown;
        shardId?: unknown;
        reason?: unknown;
        exampleIds?: unknown;
        examples?: unknown;
        onlyFailing?: unknown;
        includePassing?: unknown;
        campaign?:
          | {
              slug?: unknown;
              title?: unknown;
              description?: unknown;
              dialect?: unknown;
              challengeType?: unknown;
              targetAnnotations?: unknown;
              consensusMinVotes?: unknown;
              consensusAgreementThreshold?: unknown;
              bountyPoints?: unknown;
            }
          | undefined;
      };

      const action = typeof body.action === "string" ? body.action.trim() : "";
      if (action !== "quarantine" && action !== "spawn_campaign") {
        return res.status(400).json({ error: "action must be either 'quarantine' or 'spawn_campaign'." });
      }

      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 1000) : "";

      if (action === "quarantine") {
        let recipeName = typeof body.recipeName === "string" ? body.recipeName.trim() : "";
        if (!recipeName && typeof body.shardId === "string" && body.shardId.trim()) {
          const shardRecipeName = database.recipeDebug.getCompiledShardRecipeName(body.shardId.trim());
          if (shardRecipeName) recipeName = shardRecipeName;
        }
        if (!recipeName) {
          return res.status(400).json({ error: "recipeName (or valid shardId) is required for bulk quarantine." });
        }

        const idSet = new Set<string>();
        if (Array.isArray(body.exampleIds)) {
          for (const id of body.exampleIds) {
            if (typeof id === "string" && id.trim()) idSet.add(id.trim());
          }
        }
        if (Array.isArray(body.examples)) {
          for (const ex of body.examples) {
            if (ex && typeof ex === "object") {
              const obj = ex as Record<string, unknown>;
              const key =
                (typeof obj["exampleId"] === "string" && obj["exampleId"].trim()) ||
                (typeof obj["uri"] === "string" && obj["uri"].trim()) ||
                "";
              if (key) idSet.add(key);
            }
          }
        }

        const targetIds = Array.from(idSet);
        if (targetIds.length === 0) {
          return res.status(400).json({ error: "At least one exampleId or example object is required." });
        }

        const createdPatches = database.recipeDebug
          .bulkQuarantineOverlayPatches({
            recipeName,
            exampleIds: targetIds,
            reason: reason || "Bulk quarantined from shard browser",
            createdBy: req.user!.id,
          })
          .map(mapPatchRow);

        return res.status(201).json({
          success: true,
          action: "quarantine",
          recipeName,
          quarantinedCount: createdPatches.length,
          patches: createdPatches,
        });
      }

      // action === "spawn_campaign"
      ensureAnnotationCampaignSchema(database);

      interface BulkSpawnInput {
        exampleId?: string | undefined;
        uri: string;
        dialect: string;
        source: string;
        title?: string | undefined;
        prompt?: string | undefined;
        deltaTTrigger?: number | undefined;
      }

      const rawList: BulkSpawnInput[] = [];
      if (Array.isArray(body.examples)) {
        for (let i = 0; i < body.examples.length; i++) {
          const item = body.examples[i];
          if (!item || typeof item !== "object") continue;
          const obj = item as Record<string, unknown>;
          if (typeof obj["source"] !== "string") continue;
          const uri =
            (typeof obj["uri"] === "string" && obj["uri"].trim()) ||
            (typeof obj["exampleId"] === "string" && obj["exampleId"].trim()) ||
            `example_${i}`;
          const dialect =
            typeof obj["dialect"] === "string" && obj["dialect"].trim()
              ? obj["dialect"].trim().toLowerCase()
              : "modelica";
          rawList.push({
            exampleId: typeof obj["exampleId"] === "string" ? obj["exampleId"].trim() : undefined,
            uri,
            dialect,
            source: obj["source"],
            title: typeof obj["title"] === "string" ? obj["title"].trim() : undefined,
            prompt: typeof obj["prompt"] === "string" ? obj["prompt"].trim() : undefined,
            deltaTTrigger:
              typeof obj["deltaTTrigger"] === "number" && Number.isFinite(obj["deltaTTrigger"])
                ? obj["deltaTTrigger"]
                : undefined,
          });
        }
      }

      if (rawList.length === 0) {
        return res.status(400).json({ error: "examples[] with source strings is required for spawn_campaign." });
      }

      const evaluated = rawList.map((item) => {
        const cert = evaluateFormalGatesForCandidate(item.source, item.dialect);
        return {
          item,
          cert,
          passed: passesAllFormalGates(cert),
        };
      });

      const failing = evaluated.filter((e) => !e.passed);
      const passing = evaluated.filter((e) => e.passed);

      if (body.onlyFailing === true && failing.length === 0) {
        return res.status(400).json({ error: "No failing examples found among selected rows." });
      }

      const targets = body.includePassing === true ? evaluated : failing.length > 0 ? failing : evaluated;
      const skippedPassingCount = body.includePassing === true ? 0 : failing.length > 0 ? passing.length : 0;

      const campCfg = body.campaign ?? {};
      const recipeName = typeof body.recipeName === "string" ? body.recipeName.trim() : "";
      const campTitle =
        typeof campCfg.title === "string" && campCfg.title.trim()
          ? campCfg.title.trim()
          : `Fix-It Sprint: ${recipeName || "Shard Triage"}`;
      const baseSlug =
        typeof campCfg.slug === "string" && campCfg.slug.trim()
          ? slugifyCampaignTitle(campCfg.slug.trim())
          : `${slugifyCampaignTitle(campTitle)}-${crypto.randomBytes(3).toString("hex")}`;
      const uniqueDialects = Array.from(new Set(targets.map((t) => t.item.dialect)));
      const campDialect =
        typeof campCfg.dialect === "string" && campCfg.dialect.trim()
          ? campCfg.dialect.trim().toLowerCase()
          : uniqueDialects.length === 1
            ? uniqueDialects[0]!
            : "polyglot";
      const campChallengeType =
        typeof campCfg.challengeType === "string" &&
        ["pairwise_arena", "fix_it_bounty", "tolerance_labeling", "mixed"].includes(campCfg.challengeType.trim())
          ? campCfg.challengeType.trim()
          : "fix_it_bounty";
      const challengeTypeForRows: RlhfChallengeType =
        campChallengeType === "mixed" || campChallengeType === "pairwise_arena"
          ? "fix_it_bounty"
          : (campChallengeType as RlhfChallengeType);
      const targetAnnotations =
        typeof campCfg.targetAnnotations === "number" &&
        Number.isFinite(campCfg.targetAnnotations) &&
        campCfg.targetAnnotations >= 1
          ? Math.floor(campCfg.targetAnnotations)
          : Math.max(targets.length * 3, 10);
      const consensusMinVotes =
        typeof campCfg.consensusMinVotes === "number" &&
        Number.isFinite(campCfg.consensusMinVotes) &&
        campCfg.consensusMinVotes >= 1
          ? Math.floor(campCfg.consensusMinVotes)
          : 3;
      const consensusAgreementThreshold =
        typeof campCfg.consensusAgreementThreshold === "number" &&
        Number.isFinite(campCfg.consensusAgreementThreshold) &&
        campCfg.consensusAgreementThreshold > 0 &&
        campCfg.consensusAgreementThreshold <= 1
          ? campCfg.consensusAgreementThreshold
          : 0.75;
      const bountyPoints =
        typeof campCfg.bountyPoints === "number" && Number.isFinite(campCfg.bountyPoints) && campCfg.bountyPoints >= 0
          ? Math.floor(campCfg.bountyPoints)
          : 25;
      const campDescription =
        typeof campCfg.description === "string" && campCfg.description.trim()
          ? campCfg.description.trim().slice(0, 2000)
          : reason || `Auto-spawned campaign for ${targets.length} failing example(s).`;

      const defaultGov = JSON.stringify({
        allowRag: true,
        allowPretrain: false,
        allowPosttrain: true,
        tenantScope: "public",
      });

      const preparedChallenges = targets.map((target) => {
        const chTitle = target.item.title || `Repair failing ${target.item.dialect} example: ${target.item.uri}`;
        const diagSummary =
          target.cert.diagnostics.length > 0 ? target.cert.diagnostics.join(" ") : "Formal gate verification failure.";
        const chPrompt =
          target.item.prompt ||
          `Repair '${target.item.uri}' so all 4 formal verification gates pass. Diagnostics: ${diagSummary}`;
        const priorityScore = computeChallengePriorityScore({
          deltaTTrigger: target.item.deltaTTrigger ?? null,
          challengeType: challengeTypeForRows,
          sourceCode: target.item.source,
          dialect: target.item.dialect,
        });

        return {
          challengeType: challengeTypeForRows,
          dialect: target.item.dialect,
          title: chTitle,
          prompt: chPrompt,
          sourceCode: target.item.source,
          deltaTTrigger: target.item.deltaTTrigger ?? null,
          priorityScore,
          aiGovernanceJson: defaultGov,
          uri: target.item.uri,
          diagnostics: target.cert.diagnostics,
        };
      });

      const { campaign: createdCampaign, challengeIds } = database.recipeDebug.createCampaignWithChallenges({
        baseSlug,
        title: campTitle,
        description: campDescription,
        dialect: campDialect,
        challengeType: campChallengeType,
        targetAnnotations,
        consensusMinVotes,
        consensusAgreementThreshold,
        bountyPoints,
        createdBy: req.user!.id,
        challenges: preparedChallenges.map((c) => ({
          challengeType: c.challengeType,
          dialect: c.dialect,
          title: c.title,
          prompt: c.prompt,
          sourceCode: c.sourceCode,
          deltaTTrigger: c.deltaTTrigger,
          priorityScore: c.priorityScore,
          aiGovernanceJson: c.aiGovernanceJson,
        })),
      });

      const spawnedChallenges = preparedChallenges.map((c, idx) => ({
        id: challengeIds[idx]!,
        campaignId: createdCampaign.id,
        challengeType: c.challengeType,
        dialect: c.dialect,
        title: c.title,
        uri: c.uri,
        priorityScore: c.priorityScore,
        diagnostics: c.diagnostics,
      }));

      return res.status(201).json({
        success: true,
        action: "spawn_campaign",
        campaign: {
          id: createdCampaign.id,
          slug: createdCampaign.slug,
          title: createdCampaign.title,
          description: createdCampaign.description,
          dialect: createdCampaign.dialect,
          challengeType: createdCampaign.challenge_type,
          targetAnnotations: createdCampaign.target_annotations,
          consensusMinVotes: createdCampaign.consensus_min_votes,
          consensusAgreementThreshold: createdCampaign.consensus_agreement_threshold,
          bountyPoints: createdCampaign.bounty_points,
          status: createdCampaign.status,
          createdAt: createdCampaign.created_at,
        },
        challenges: spawnedChallenges,
        spawnedCount: spawnedChallenges.length,
        skippedPassingCount,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to execute recipe bulk action") });
    }
  });

  /**
   * POST /api/v1/recipes/release-posttrain
   * Snapshots all `consensus_reached` and `adjudicated` RLHF challenges (excluding honeypots and non-public)
   * into compiled `m_init`-bucketed `dataset-posttrain` shards and signs the release manifest via Ed25519.
   */
  router.post("/release-posttrain", requireAuth, (req: Request, res: Response) => {
    try {
      ensureAnnotationCampaignSchema(database);

      const body = (req.body ?? {}) as {
        recipeName?: unknown;
        recipeVersion?: unknown;
        dialect?: unknown;
        campaignId?: unknown;
        examplesPerShard?: unknown;
        mCap?: unknown;
        requireFormalPass?: unknown;
        sourceLockfile?: Record<string, string> | undefined;
        originInstance?: unknown;
        verificationMethod?: unknown;
      };

      const recipeName =
        typeof body.recipeName === "string" && body.recipeName.trim() ? body.recipeName.trim() : "@ms/rlhf-posttrain";
      const recipeVersion =
        typeof body.recipeVersion === "string" && body.recipeVersion.trim() ? body.recipeVersion.trim() : "1.0.0";
      const dialectFilter =
        typeof body.dialect === "string" && body.dialect.trim() && body.dialect.trim().toLowerCase() !== "all"
          ? body.dialect.trim().toLowerCase()
          : undefined;
      if (!isAdminOrSteward(database, req, dialectFilter)) {
        return res.status(403).json({
          error: "Forbidden: administrator or domain steward role is required to release post-train snapshots.",
        });
      }
      const campaignIdFilter =
        typeof body.campaignId === "number" && Number.isInteger(body.campaignId) && body.campaignId > 0
          ? body.campaignId
          : undefined;

      const eligibleRows = database.recipeDebug.listEligibleReleaseChallenges({
        dialect: dialectFilter,
        campaignId: campaignIdFilter,
      });

      const files: RawDatasetFileInput[] = [];
      const includedChallengeIds: number[] = [];
      let excludedHoneypotCount = 0;
      let excludedNonPublicCount = 0;
      let allGate1 = true;
      let allGate2 = true;
      let allGate3 = true;
      let allGate4 = true;

      for (const ch of eligibleRows) {
        if (ch.is_honeypot === 1) {
          excludedHoneypotCount++;
          continue;
        }
        const gov = parseJsonSafe<AiGovernancePolicy>(ch.ai_governance_json, {
          allowRag: true,
          allowPretrain: false,
          allowPosttrain: true,
          tenantScope: "public",
        });
        if (!gov.allowPosttrain || gov.tenantScope !== "public") {
          excludedNonPublicCount++;
          continue;
        }

        const cands = database.recipeDebug.listReleaseCandidatesForChallenge(ch.id);
        const anns = database.recipeDebug.listReleaseAnnotationsForChallenge(ch.id);

        if (ch.challenge_type === "pairwise_arena" && cands.length >= 2) {
          let chosen =
            ch.winning_candidate_id != null ? cands.find((c) => c.id === ch.winning_candidate_id) : undefined;
          if (!chosen) {
            const scores = new Map<number, number>();
            for (const a of anns) {
              if (a.preference_outcome === "candidate" && a.preferred_candidate_id != null) {
                scores.set(a.preferred_candidate_id, (scores.get(a.preferred_candidate_id) ?? 0) + a.weight);
              }
            }
            const ranked = [...cands].sort((a, b) => (scores.get(b.id) ?? 0) - (scores.get(a.id) ?? 0));
            chosen = ranked[0];
          }
          if (chosen && chosen.code.trim()) {
            const cert =
              parseJsonSafe<FormalCertificateSummary | null>(chosen.formal_cert_json, null) ??
              evaluateFormalGatesForCandidate(chosen.code, chosen.dialect);
            allGate1 = allGate1 && cert.gate1GlrSyntax;
            allGate2 = allGate2 && cert.gate2QudvUnits;
            allGate3 = allGate3 && cert.gate3SmtFeasibility;
            allGate4 = allGate4 && cert.gate4DaeBalance;

            files.push({
              uri: `dataset://posttrain/${recipeName}@${recipeVersion}/challenge-${ch.id}/chosen.${chosen.dialect}`,
              dialect: chosen.dialect,
              source: chosen.code,
            });
            includedChallengeIds.push(ch.id);
          }
        } else if (ch.challenge_type === "fix_it_bounty") {
          const bestFix = anns.find((a) => typeof a.fixed_code === "string" && a.fixed_code.trim().length > 0);
          if (bestFix?.fixed_code) {
            const cert =
              parseJsonSafe<FormalCertificateSummary | null>(bestFix.fixed_formal_cert_json, null) ??
              evaluateFormalGatesForCandidate(bestFix.fixed_code, ch.dialect);
            allGate1 = allGate1 && cert.gate1GlrSyntax;
            allGate2 = allGate2 && cert.gate2QudvUnits;
            allGate3 = allGate3 && cert.gate3SmtFeasibility;
            allGate4 = allGate4 && cert.gate4DaeBalance;

            files.push({
              uri: `dataset://posttrain/${recipeName}@${recipeVersion}/challenge-${ch.id}/fix.${ch.dialect}`,
              dialect: ch.dialect,
              source: bestFix.fixed_code,
            });
            includedChallengeIds.push(ch.id);
          }
        } else if (ch.challenge_type === "tolerance_labeling" && ch.source_code) {
          const cert = evaluateFormalGatesForCandidate(ch.source_code, ch.dialect);
          allGate1 = allGate1 && cert.gate1GlrSyntax;
          allGate2 = allGate2 && cert.gate2QudvUnits;
          allGate3 = allGate3 && cert.gate3SmtFeasibility;
          allGate4 = allGate4 && cert.gate4DaeBalance;

          files.push({
            uri: `dataset://posttrain/${recipeName}@${recipeVersion}/challenge-${ch.id}/tolerance.${ch.dialect}`,
            dialect: ch.dialect,
            source: ch.source_code,
          });
          includedChallengeIds.push(ch.id);
        }
      }

      if (files.length === 0) {
        return res.status(400).json({
          error:
            "No eligible public consensus_reached or adjudicated RLHF challenges available for post-train release.",
          excludedHoneypotCount,
          excludedNonPublicCount,
        });
      }

      const mlStorageDir = resolveMlStorageDir(database, storageDir);
      const examplesPerShard =
        typeof body.examplesPerShard === "number" &&
        Number.isFinite(body.examplesPerShard) &&
        body.examplesPerShard >= 1
          ? Math.floor(body.examplesPerShard)
          : undefined;
      const mCap =
        typeof body.mCap === "number" && Number.isFinite(body.mCap) && body.mCap >= 1
          ? Math.floor(body.mCap)
          : undefined;

      const compileResult = compileDatasetShards(database, mlStorageDir, {
        recipeName,
        recipeVersion,
        datasetKind: "dataset-posttrain",
        files,
        aiGovernance: {
          allowRag: true,
          allowPretrain: false,
          allowPosttrain: true,
          tenantScope: "public",
        },
        requireFormalPass: body.requireFormalPass === true,
        applyOverlayPatches: true,
        ...(examplesPerShard !== undefined ? { examplesPerShard } : {}),
        ...(mCap !== undefined ? { mCap } : {}),
        sourceLockfile: {
          ...(body.sourceLockfile ?? {}),
          rlhfChallengeCount: String(includedChallengeIds.length),
        },
      });

      const manifestPayload: DatasetManifestPayload = {
        datasetKind: "dataset-posttrain",
        recipeName,
        recipeVersion,
        originInstance:
          typeof body.originInstance === "string" && body.originInstance.trim() ? body.originInstance.trim() : "local",
        releaseType: "rlhf-posttrain-snapshot",
        snapshotAtIso: new Date().toISOString(),
        includedChallengeIds,
        includedChallengeCount: includedChallengeIds.length,
        excludedHoneypotCount,
        excludedNonPublicCount,
        shards: compileResult.shards.map((s) => ({
          shardId: s.shardId,
          dialect: s.dialect,
          mMin: s.mMin,
          mMax: s.mMax,
          exampleCount: s.exampleCount,
          byteSize: s.byteSize,
          downloadUrl: `/api/v1/memory/datasets/shards/${s.shardId}`,
        })),
        sourceLockfile: {
          ...(body.sourceLockfile ?? {}),
          rlhfChallengeCount: String(includedChallengeIds.length),
        },
        formalCertSummary: {
          gate1: allGate1,
          gate2: allGate2,
          gate3: allGate3,
          gate4: allGate4,
        },
      };

      const persistentKey = getDefaultDatasetSigningKeyPair(database);
      const signedManifest = signDatasetManifestEd25519(manifestPayload, {
        privateKeyPem: persistentKey.privateKeyPem,
        ...(typeof body.verificationMethod === "string" && body.verificationMethod.trim()
          ? { verificationMethod: body.verificationMethod.trim() }
          : {}),
      });

      for (const shard of compileResult.shards) {
        const enriched = {
          ...shard.provenance,
          releaseType: "rlhf-posttrain-snapshot",
          includedChallengeIds,
          signedManifestProof: {
            payloadSha256: signedManifest.proof.payloadSha256,
            publicKeyMultibase: signedManifest.proof.publicKeyMultibase,
            verificationMethod: signedManifest.proof.verificationMethod,
            created: signedManifest.proof.created,
          },
        };
        shard.provenance = enriched;
        database.recipeDebug.updateCompiledShardProvenance(shard.shardId, JSON.stringify(enriched));
      }

      return res.status(201).json({
        success: true,
        recipeName,
        recipeVersion,
        datasetKind: "dataset-posttrain",
        includedChallengeCount: includedChallengeIds.length,
        includedChallengeIds,
        excludedHoneypotCount,
        excludedNonPublicCount,
        verifiedExamples: compileResult.verifiedExamples,
        rejectedExamples: compileResult.rejectedExamples,
        shards: compileResult.shards,
        manifest: signedManifest.manifest,
        proof: signedManifest.proof,
        signedManifest,
      });
    } catch (err) {
      return res.status(500).json({ error: publicErrorMessage(err, "Failed to release post-train RLHF snapshot") });
    }
  });

  return router;
}
