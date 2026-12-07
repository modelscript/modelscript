// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RlhfChallengeType, TenantScope } from "@modelscript/runtime";
import crypto from "node:crypto";
import { BaseRepository } from "./base.js";

export type OverlayPatchAction = "quarantine" | "patch_source" | "hypergraph_override";
export type CompiledShardDatasetKind = "dataset-pretrain" | "dataset-posttrain" | "training-recipe";
export type RlhfConsensusStatus = "pending" | "consensus_reached" | "needs_adjudication" | "adjudicated";

export interface OverlayPatchRow {
  id: number;
  recipe_name: string;
  example_id: string;
  action: OverlayPatchAction;
  reason: string;
  patched_source: string | null;
  overrides_json: string | null;
  created_by: number | null;
  space_id?: string | null;
  created_at: string;
}

export interface CompiledDatasetShardRow {
  shard_id: string;
  recipe_name: string;
  recipe_version: string;
  dataset_kind: CompiledShardDatasetKind;
  dialect: string;
  m_min: number;
  m_max: number;
  example_count: number;
  storage_path: string;
  byte_size: number;
  tenant_scope: TenantScope;
  provenance_json: string;
  created_at: string;
}

export interface MemoryChunkSymbolTagsRow {
  symbol_tags_json: string;
}

export interface MemoryChunkLineageRow {
  chunk_id: string;
  source_kind: string;
  source_uri: string;
  package_name: string | null;
  package_version: string | null;
  git_sha: string | null;
  dialect: string;
  tenant_scope: TenantScope;
  org_id: number | null;
  formal_verified: number;
  symbol_tags_json: string;
  updated_at: string;
}

export interface RlhfCampaignRow {
  id: number;
  slug: string;
  title: string;
  description: string;
  dialect: string;
  challenge_type: string;
  target_annotations: number;
  completed_annotations: number;
  consensus_min_votes: number;
  consensus_agreement_threshold: number;
  bounty_points: number;
  status: string;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface RlhfChallengeRow {
  id: number;
  post_id: number | null;
  created_by: number | null;
  challenge_type: RlhfChallengeType;
  dialect: string;
  title: string;
  prompt: string;
  source_code: string | null;
  delta_t_trigger: number | null;
  is_honeypot: number;
  gold_answer_json: string | null;
  ai_governance_json: string;
  status: string;
  campaign_id: number | null;
  priority_score: number;
  consensus_status: RlhfConsensusStatus;
  winning_candidate_id: number | null;
  adjudicated_by: number | null;
  adjudication_notes: string | null;
  skip_count: number;
  flag_count: number;
  created_at: string;
  updated_at: string;
}

export interface ReleaseCandidateRow {
  id: number;
  label: string;
  code: string;
  dialect: string;
  formal_cert_json: string;
}

export interface ReleaseAnnotationRow {
  id: number;
  preferred_candidate_id: number | null;
  preference_outcome: string;
  fixed_code: string | null;
  fixed_formal_cert_json: string | null;
  hypergraph_overrides_json: string | null;
  weight: number;
}

export interface ListOverlayPatchesFilter {
  recipeName?: string | undefined;
  exampleId?: string | undefined;
  spaceId?: string | undefined;
}

export interface CreateOverlayPatchInput {
  recipeName: string;
  exampleId: string;
  action: OverlayPatchAction;
  reason: string;
  patchedSource: string | null;
  overridesJson: string | null;
  createdBy: number | null;
  spaceId?: string | null | undefined;
}

export interface BulkQuarantineOverlayPatchesInput {
  recipeName: string;
  exampleIds: string[];
  reason: string;
  createdBy: number;
  spaceId?: string | null | undefined;
}

export interface CreateCampaignChallengeInput {
  challengeType: RlhfChallengeType;
  dialect: string;
  title: string;
  prompt: string;
  sourceCode: string;
  deltaTTrigger: number | null;
  priorityScore: number;
  aiGovernanceJson: string;
}

export interface CreateCampaignWithChallengesInput {
  baseSlug: string;
  title: string;
  description: string;
  dialect: string;
  challengeType: string;
  targetAnnotations: number;
  consensusMinVotes: number;
  consensusAgreementThreshold: number;
  bountyPoints: number;
  createdBy: number;
  challenges: CreateCampaignChallengeInput[];
}

export interface ListEligibleReleaseChallengesFilter {
  dialect?: string | undefined;
  campaignId?: number | undefined;
}

export class RecipeDebugRepository extends BaseRepository {
  listMemoryChunkSymbolTags(callerOrgId: number | null): MemoryChunkSymbolTagsRow[] {
    if (callerOrgId !== null) {
      return this.all<MemoryChunkSymbolTagsRow>(
        `SELECT symbol_tags_json FROM memory_chunks
         WHERE tenant_scope = 'public' OR (tenant_scope IN ('org', 'project-private') AND org_id = ?)`,
        callerOrgId,
      );
    }
    return this.all<MemoryChunkSymbolTagsRow>(
      `SELECT symbol_tags_json FROM memory_chunks WHERE tenant_scope = 'public'`,
    );
  }

  listOverlayPatches(filter?: ListOverlayPatchesFilter): OverlayPatchRow[] {
    const where: string[] = [];
    const params: unknown[] = [];
    if (filter?.recipeName) {
      where.push("recipe_name = ?");
      params.push(filter.recipeName);
    }
    if (filter?.exampleId) {
      where.push("example_id = ?");
      params.push(filter.exampleId);
    }
    if (filter?.spaceId) {
      where.push("space_id = ?");
      params.push(filter.spaceId);
    }

    const sql =
      where.length > 0
        ? `SELECT * FROM dataset_overlay_patches WHERE ${where.join(" AND ")} ORDER BY created_at DESC, id DESC`
        : `SELECT * FROM dataset_overlay_patches ORDER BY created_at DESC, id DESC`;

    return this.all<OverlayPatchRow>(sql, ...params);
  }

  createOverlayPatch(input: CreateOverlayPatchInput): OverlayPatchRow {
    return this.transaction(() => {
      const info = this.run(
        `INSERT INTO dataset_overlay_patches (
           recipe_name, example_id, action, reason, patched_source, overrides_json, created_by, space_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        input.recipeName,
        input.exampleId,
        input.action,
        input.reason,
        input.patchedSource,
        input.overridesJson,
        input.createdBy,
        input.spaceId ?? null,
      );
      return this.get<OverlayPatchRow>(`SELECT * FROM dataset_overlay_patches WHERE id = ?`, info.lastInsertRowid)!;
    });
  }

  searchOverlayPatchesForLineage(needle: string, likePattern: string): OverlayPatchRow[] {
    return this.all<OverlayPatchRow>(
      `SELECT * FROM dataset_overlay_patches
       WHERE example_id = ? OR LOWER(example_id) LIKE LOWER(?) OR LOWER(recipe_name) LIKE LOWER(?)
       ORDER BY created_at DESC, id DESC`,
      needle,
      likePattern,
      likePattern,
    );
  }

  listPublicCompiledDatasetShards(): CompiledDatasetShardRow[] {
    return this.all<CompiledDatasetShardRow>(
      `SELECT * FROM compiled_dataset_shards
       WHERE tenant_scope = 'public'
       ORDER BY created_at DESC`,
    );
  }

  searchMemoryChunksForLineage(
    callerOrgId: number | null,
    needle: string,
    likePattern: string,
  ): MemoryChunkLineageRow[] {
    if (callerOrgId !== null) {
      return this.all<MemoryChunkLineageRow>(
        `SELECT chunk_id, source_kind, source_uri, package_name, package_version, git_sha,
                dialect, tenant_scope, org_id, formal_verified, symbol_tags_json, updated_at
         FROM memory_chunks
         WHERE (tenant_scope = 'public' OR (tenant_scope IN ('org', 'project-private') AND org_id = ?))
           AND (
             chunk_id = ?
             OR LOWER(source_uri) LIKE LOWER(?)
             OR LOWER(COALESCE(package_name, '')) LIKE LOWER(?)
             OR LOWER(symbol_tags_json) LIKE LOWER(?)
           )
         ORDER BY updated_at DESC
         LIMIT 200`,
        callerOrgId,
        needle,
        likePattern,
        likePattern,
        likePattern,
      );
    }

    return this.all<MemoryChunkLineageRow>(
      `SELECT chunk_id, source_kind, source_uri, package_name, package_version, git_sha,
              dialect, tenant_scope, org_id, formal_verified, symbol_tags_json, updated_at
       FROM memory_chunks
       WHERE tenant_scope = 'public'
         AND (
           chunk_id = ?
           OR LOWER(source_uri) LIKE LOWER(?)
           OR LOWER(COALESCE(package_name, '')) LIKE LOWER(?)
           OR LOWER(symbol_tags_json) LIKE LOWER(?)
         )
       ORDER BY updated_at DESC
       LIMIT 200`,
      needle,
      likePattern,
      likePattern,
      likePattern,
    );
  }

  getCompiledDatasetShardById(shardId: string): CompiledDatasetShardRow | undefined {
    return this.get<CompiledDatasetShardRow>(`SELECT * FROM compiled_dataset_shards WHERE shard_id = ?`, shardId);
  }

  getCompiledShardRecipeName(shardId: string): string | undefined {
    const row = this.get<{ recipe_name: string }>(
      `SELECT recipe_name FROM compiled_dataset_shards WHERE shard_id = ?`,
      shardId,
    );
    return row?.recipe_name;
  }

  bulkQuarantineOverlayPatches(input: BulkQuarantineOverlayPatchesInput): OverlayPatchRow[] {
    const insertStmt = this.prepare(
      `INSERT INTO dataset_overlay_patches (
         recipe_name, example_id, action, reason, patched_source, overrides_json, created_by, space_id
       ) VALUES (?, ?, 'quarantine', ?, NULL, NULL, ?, ?)`,
    );
    const selectStmt = this.prepare(`SELECT * FROM dataset_overlay_patches WHERE id = ?`);

    return this.transaction(() => {
      const created: OverlayPatchRow[] = [];
      for (const exId of input.exampleIds) {
        const info = insertStmt.run(input.recipeName, exId, input.reason, input.createdBy, input.spaceId ?? null);
        const row = selectStmt.get(info.lastInsertRowid) as OverlayPatchRow;
        created.push(row);
      }
      return created;
    });
  }

  createCampaignWithChallenges(input: CreateCampaignWithChallengesInput): {
    campaign: RlhfCampaignRow;
    challengeIds: number[];
  } {
    const slugCheckStmt = this.prepare(`SELECT id FROM rlhf_campaigns WHERE slug = ?`);
    const insertCampaignStmt = this.prepare(
      `INSERT INTO rlhf_campaigns (
         slug, title, description, dialect, challenge_type,
         target_annotations, consensus_min_votes, consensus_agreement_threshold,
         bounty_points, status, created_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?)`,
    );
    const selectCampaignStmt = this.prepare(`SELECT * FROM rlhf_campaigns WHERE id = ?`);
    const insertChallengeStmt = this.prepare(
      `INSERT INTO rlhf_challenges (
         campaign_id, created_by, challenge_type, dialect, title, prompt,
         source_code, delta_t_trigger, priority_score, consensus_status, ai_governance_json
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?)`,
    );

    return this.transaction(() => {
      const slugExists = slugCheckStmt.get(input.baseSlug) as { id: number } | undefined;
      const finalSlug = slugExists ? `${input.baseSlug}-${crypto.randomBytes(2).toString("hex")}` : input.baseSlug;

      const campInfo = insertCampaignStmt.run(
        finalSlug,
        input.title,
        input.description,
        input.dialect,
        input.challengeType,
        input.targetAnnotations,
        input.consensusMinVotes,
        input.consensusAgreementThreshold,
        input.bountyPoints,
        input.createdBy,
      );
      const campaignId = Number(campInfo.lastInsertRowid);
      const campaign = selectCampaignStmt.get(campaignId) as RlhfCampaignRow;

      const challengeIds: number[] = [];
      for (const ch of input.challenges) {
        const chInfo = insertChallengeStmt.run(
          campaignId,
          input.createdBy,
          ch.challengeType,
          ch.dialect,
          ch.title,
          ch.prompt,
          ch.sourceCode,
          ch.deltaTTrigger,
          ch.priorityScore,
          ch.aiGovernanceJson,
        );
        challengeIds.push(Number(chInfo.lastInsertRowid));
      }

      return { campaign, challengeIds };
    });
  }

  listEligibleReleaseChallenges(filter?: ListEligibleReleaseChallengesFilter): RlhfChallengeRow[] {
    const where: string[] = ["consensus_status IN ('consensus_reached', 'adjudicated')"];
    const params: unknown[] = [];
    if (filter?.dialect) {
      where.push("dialect = ?");
      params.push(filter.dialect);
    }
    if (filter?.campaignId !== undefined) {
      where.push("campaign_id = ?");
      params.push(filter.campaignId);
    }

    return this.all<RlhfChallengeRow>(
      `SELECT * FROM rlhf_challenges WHERE ${where.join(" AND ")} ORDER BY id ASC`,
      ...params,
    );
  }

  listReleaseCandidatesForChallenge(challengeId: number): ReleaseCandidateRow[] {
    return this.all<ReleaseCandidateRow>(
      `SELECT id, label, code, dialect, formal_cert_json FROM rlhf_candidates WHERE challenge_id = ? ORDER BY id ASC`,
      challengeId,
    );
  }

  listReleaseAnnotationsForChallenge(challengeId: number): ReleaseAnnotationRow[] {
    return this.all<ReleaseAnnotationRow>(
      `SELECT id, preferred_candidate_id, preference_outcome, fixed_code, fixed_formal_cert_json, hypergraph_overrides_json, weight
       FROM rlhf_annotations WHERE challenge_id = ? ORDER BY weight DESC, id ASC`,
      challengeId,
    );
  }

  updateCompiledShardProvenance(shardId: string, provenanceJson: string): void {
    this.run(`UPDATE compiled_dataset_shards SET provenance_json = ? WHERE shard_id = ?`, provenanceJson, shardId);
  }
}
