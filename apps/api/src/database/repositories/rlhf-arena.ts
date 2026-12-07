// SPDX-License-Identifier: AGPL-3.0-or-later

import { compileRelationalHypergraph } from "@modelscript/ml";
import { type FormalCertificateSummary, type RlhfChallengeType } from "@modelscript/runtime";
import { BaseRepository } from "./base.js";

export type ConsensusStatus = "pending" | "consensus_reached" | "needs_adjudication" | "adjudicated";

export interface ChallengeDbRow {
  id: number;
  post_id: number | null;
  space_id: string | null;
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
  consensus_status: ConsensusStatus;
  winning_candidate_id: number | null;
  adjudicated_by: number | null;
  adjudication_notes: string | null;
  skip_count: number;
  flag_count: number;
  created_at: string;
  updated_at: string;
}

export interface CampaignDbRow {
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

export interface CandidateDbRow {
  id: number;
  challenge_id: number;
  label: string;
  code: string;
  dialect: string;
  artifact_id: string | null;
  formal_cert_json: string;
  m_init: number;
  token_count: number;
  hypergraph_groups_json: string;
  created_at: string;
}

export interface AnnotationDbRow {
  id: number;
  challenge_id: number;
  user_id: number;
  preferred_candidate_id: number | null;
  preference_outcome: "candidate" | "tie" | "both_bad";
  rationale_tags_json: string;
  notes: string;
  fixed_code: string | null;
  fixed_formal_cert_json: string | null;
  hypergraph_overrides_json: string | null;
  weight: number;
  honeypot_passed: number | null;
  created_at: string;
}

export interface ReputationDbRow {
  user_id: number;
  domain: string;
  trust_score: number;
  total_annotations: number;
  honeypot_hits: number;
  honeypot_misses: number;
  verified_fixes: number;
  updated_at: string;
}

export interface DomainStewardRoleDbRow {
  user_id: number;
  domain: string;
  role: "reviewer" | "steward" | "release_manager";
  granted_by: number | null;
  created_at: string;
}

export interface LeaderboardRawRow {
  user_id: number;
  username: string;
  display_name: string | null;
  domain: string;
  trust_score: number;
  total_annotations: number;
  honeypot_hits: number;
  honeypot_misses: number;
  verified_fixes: number;
}

export interface SftPackChallengeRow extends ChallengeDbRow {
  post_like_count: number | null;
}

export interface SetDominanceSummary {
  hasFormalDominance: boolean;
  dominantCandidateId: number | null;
  alignedWithVotes: boolean;
  formalConflict: boolean;
}

export interface ConsensusEvaluationResult {
  status: ConsensusStatus;
  winningCandidateId: number | null;
  annotationCount: number;
  consensusMinVotes: number;
  agreementThreshold: number;
  agreementRatio: number;
  setDominance: SetDominanceSummary;
}

export interface GetNextQueueChallengeParams {
  userId: number;
  spaceId?: string | null | undefined;
  dialect?: string | undefined;
  campaignId?: number | undefined;
  challengeType?: RlhfChallengeType | undefined;
}

export interface ListChallengesParams {
  spaceId?: string | null | undefined;
  status?: string | undefined;
  dialect?: string | undefined;
  challengeType?: RlhfChallengeType | undefined;
  campaignId?: number | undefined;
  consensusStatus?: string | undefined;
  limit: number;
}

export interface VerifiedCandidateInput {
  label: string;
  candCode: string;
  candDialect: string;
  artifactId: string | null;
  cert: FormalCertificateSummary;
}

export interface CreateChallengeWithCandidatesInput {
  postId: number | null;
  campaignId: number | null;
  spaceId?: string | null | undefined;
  createdBy: number;
  challengeType: RlhfChallengeType;
  dialect: string;
  title: string;
  prompt: string;
  sourceCode: string | null;
  deltaTTrigger: number | null;
  priorityScore: number;
  isHoneypot: boolean;
  goldAnswerJson: string | null;
  aiGovernanceJson: string;
  verifiedCandidates: VerifiedCandidateInput[];
}

export interface SubmitAnnotationInput {
  challenge: ChallengeDbRow;
  userId: number;
  preferredCandidateId: number | null;
  outcome: "candidate" | "tie" | "both_bad";
  rationaleTagsJson: string;
  notes: string;
  fixedCode: string | null;
  fixedFormalCertJson: string | null;
  hypergraphOverridesJson: string | null;
  trustScore: number;
  honeypotPassed: number | null;
  hasFixedCert: boolean;
}

export interface ListAdjudicationChallengesParams {
  spaceId?: string | null | undefined;
  dialect?: string | undefined;
  campaignId?: number | undefined;
  limit: number;
}

export interface AdjudicateChallengeInput {
  challengeId: number;
  winningCandidateId: number | null;
  adjudicatedBy: number;
  adjudicationNotes: string;
  nextStatus: "archived" | "resolved";
}

export interface ListCampaignsParams {
  status?: string | undefined;
  dialect?: string | undefined;
  limit: number;
}

export interface CreateCampaignInput {
  slug: string;
  title: string;
  description: string;
  dialect: string;
  challengeType: string;
  targetAnnotations: number;
  consensusMinVotes: number;
  consensusAgreementThreshold: number;
  bountyPoints: number;
  status: string;
  createdBy: number;
}

export class RlhfArenaRepository extends BaseRepository {
  ensureAnnotationCampaignSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS rlhf_campaigns (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        slug TEXT NOT NULL UNIQUE,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        dialect TEXT NOT NULL DEFAULT 'polyglot',
        challenge_type TEXT NOT NULL DEFAULT 'pairwise_arena'
          CHECK (challenge_type IN ('pairwise_arena', 'fix_it_bounty', 'tolerance_labeling', 'mixed')),
        target_annotations INTEGER NOT NULL DEFAULT 50,
        completed_annotations INTEGER NOT NULL DEFAULT 0,
        consensus_min_votes INTEGER NOT NULL DEFAULT 3,
        consensus_agreement_threshold REAL NOT NULL DEFAULT 0.75,
        bounty_points INTEGER NOT NULL DEFAULT 10,
        status TEXT NOT NULL DEFAULT 'active'
          CHECK (status IN ('draft', 'active', 'paused', 'completed', 'archived')),
        created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_rlhf_campaigns_status ON rlhf_campaigns(status, dialect);
      CREATE INDEX IF NOT EXISTS idx_rlhf_campaigns_slug ON rlhf_campaigns(slug);

      CREATE TABLE IF NOT EXISTS rlhf_challenge_skips (
        challenge_id INTEGER NOT NULL REFERENCES rlhf_challenges(id) ON DELETE CASCADE,
        user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        reason TEXT NOT NULL DEFAULT '',
        is_flag INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        PRIMARY KEY (challenge_id, user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_rlhf_challenge_skips_user ON rlhf_challenge_skips(user_id);
      CREATE INDEX IF NOT EXISTS idx_rlhf_challenge_skips_flag ON rlhf_challenge_skips(challenge_id, is_flag);
    `);

    const existingCols = new Set(this.all<{ name: string }>("PRAGMA table_info(rlhf_challenges)").map((r) => r.name));
    const columnsToAdd: [string, string][] = [
      ["campaign_id", "INTEGER REFERENCES rlhf_campaigns(id) ON DELETE SET NULL"],
      ["priority_score", "REAL NOT NULL DEFAULT 0.0"],
      ["consensus_status", "TEXT NOT NULL DEFAULT 'pending'"],
      ["winning_candidate_id", "INTEGER REFERENCES rlhf_candidates(id) ON DELETE SET NULL"],
      ["adjudicated_by", "INTEGER REFERENCES users(id) ON DELETE SET NULL"],
      ["adjudication_notes", "TEXT DEFAULT NULL"],
      ["skip_count", "INTEGER NOT NULL DEFAULT 0"],
      ["flag_count", "INTEGER NOT NULL DEFAULT 0"],
    ];
    for (const [col, def] of columnsToAdd) {
      if (!existingCols.has(col)) {
        this.db.exec(`ALTER TABLE rlhf_challenges ADD COLUMN ${col} ${def};`);
      }
    }
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_rlhf_challenges_priority
        ON rlhf_challenges(status, consensus_status, priority_score DESC);
      CREATE INDEX IF NOT EXISTS idx_rlhf_challenges_campaign
        ON rlhf_challenges(campaign_id, status);
    `);
  }

  getNextQueueChallenge(params: GetNextQueueChallengeParams): {
    remainingCount: number;
    challenge: ChallengeDbRow | null;
    candidates: CandidateDbRow[];
  } {
    const where: string[] = [
      "c.status = 'open'",
      "(c.consensus_status IS NULL OR c.consensus_status = 'pending')",
      "NOT EXISTS (SELECT 1 FROM rlhf_annotations a WHERE a.challenge_id = c.id AND a.user_id = ?)",
      "NOT EXISTS (SELECT 1 FROM rlhf_challenge_skips s WHERE s.challenge_id = c.id AND s.user_id = ?)",
    ];
    const queryParams: unknown[] = [params.userId, params.userId];

    if (params.spaceId) {
      where.push("c.space_id = ?");
      queryParams.push(params.spaceId);
    }
    if (params.dialect) {
      where.push("c.dialect = ?");
      queryParams.push(params.dialect);
    }
    if (params.campaignId !== undefined) {
      where.push("c.campaign_id = ?");
      queryParams.push(params.campaignId);
    }
    if (params.challengeType) {
      where.push("c.challenge_type = ?");
      queryParams.push(params.challengeType);
    }

    const whereSql = where.join(" AND ");
    const countRow = this.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM rlhf_challenges c WHERE ${whereSql}`,
      ...queryParams,
    );
    const remainingCount = Number(countRow?.cnt ?? 0);

    if (remainingCount === 0) {
      return {
        remainingCount: 0,
        challenge: null,
        candidates: [],
      };
    }

    const row = this.get<ChallengeDbRow>(
      `SELECT c.*
       FROM rlhf_challenges c
       WHERE ${whereSql}
       ORDER BY c.priority_score DESC, COALESCE(c.delta_t_trigger, 0) DESC, c.created_at ASC, c.id ASC
       LIMIT 1`,
      ...queryParams,
    );

    if (!row) {
      return {
        remainingCount: 0,
        challenge: null,
        candidates: [],
      };
    }

    const candidates = this.listCandidatesForChallenge(row.id);
    return {
      remainingCount,
      challenge: row,
      candidates,
    };
  }

  listChallengesWithCounts(
    params: ListChallengesParams,
  ): Array<{ challenge: ChallengeDbRow & { annotation_count: number }; candidates: CandidateDbRow[] }> {
    const where: string[] = [];
    const queryParams: unknown[] = [];

    if (params.status && params.status !== "all") {
      where.push("c.status = ?");
      queryParams.push(params.status);
    }
    if (params.spaceId) {
      where.push("c.space_id = ?");
      queryParams.push(params.spaceId);
    }
    if (params.dialect) {
      where.push("c.dialect = ?");
      queryParams.push(params.dialect);
    }
    if (params.challengeType) {
      where.push("c.challenge_type = ?");
      queryParams.push(params.challengeType);
    }
    if (params.campaignId !== undefined) {
      where.push("c.campaign_id = ?");
      queryParams.push(params.campaignId);
    }
    if (params.consensusStatus) {
      where.push("c.consensus_status = ?");
      queryParams.push(params.consensusStatus);
    }

    const sql = `
      SELECT c.*,
        (SELECT COUNT(*) FROM rlhf_annotations a WHERE a.challenge_id = c.id) AS annotation_count
      FROM rlhf_challenges c
      ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY c.priority_score DESC, c.created_at DESC, c.id DESC
      LIMIT ?
    `;
    const rows = this.all<ChallengeDbRow & { annotation_count: number }>(sql, ...queryParams, params.limit);
    const candStmt = this.prepare(`SELECT * FROM rlhf_candidates WHERE challenge_id = ? ORDER BY id ASC`);

    return rows.map((row) => ({
      challenge: row,
      candidates: candStmt.all(row.id) as CandidateDbRow[],
    }));
  }

  getChallengeById(challengeId: number): ChallengeDbRow | undefined {
    return this.get<ChallengeDbRow>(`SELECT * FROM rlhf_challenges WHERE id = ?`, challengeId);
  }

  listCandidatesForChallenge(challengeId: number): CandidateDbRow[] {
    return this.all<CandidateDbRow>(
      `SELECT * FROM rlhf_candidates WHERE challenge_id = ? ORDER BY id ASC`,
      challengeId,
    );
  }

  listAnnotationsForChallenge(challengeId: number): AnnotationDbRow[] {
    return this.all<AnnotationDbRow>(`SELECT * FROM rlhf_annotations WHERE challenge_id = ?`, challengeId);
  }

  getChallengeDetails(challengeId: number):
    | {
        challenge: ChallengeDbRow;
        candidates: CandidateDbRow[];
        annotations: AnnotationDbRow[];
      }
    | undefined {
    const challenge = this.getChallengeById(challengeId);
    if (!challenge) return undefined;
    return {
      challenge,
      candidates: this.listCandidatesForChallenge(challengeId),
      annotations: this.listAnnotationsForChallenge(challengeId),
    };
  }

  campaignExists(campaignId: number): boolean {
    const row = this.get<{ id: number }>(`SELECT id FROM rlhf_campaigns WHERE id = ?`, campaignId);
    return Boolean(row);
  }

  createChallengeWithCandidates(input: CreateChallengeWithCandidatesInput): {
    challengeId: number;
    candidates: Array<{ id: number; label: string; mInit: number; tokenCount: number }>;
  } {
    const insertChallenge = this.prepare(`
      INSERT INTO rlhf_challenges (
        post_id, campaign_id, space_id, created_by, challenge_type, dialect, title, prompt,
        source_code, delta_t_trigger, priority_score, consensus_status,
        is_honeypot, gold_answer_json, ai_governance_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
    `);

    const insertCandidate = this.prepare(`
      INSERT INTO rlhf_candidates (
        challenge_id, label, code, dialect, artifact_id,
        formal_cert_json, m_init, token_count, hypergraph_groups_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    let createdChallengeId = 0;
    const createdCandidates: Array<{ id: number; label: string; mInit: number; tokenCount: number }> = [];

    this.transaction(() => {
      const info = insertChallenge.run(
        input.postId,
        input.campaignId,
        input.spaceId ?? null,
        input.createdBy,
        input.challengeType,
        input.dialect,
        input.title,
        input.prompt,
        input.sourceCode,
        input.deltaTTrigger,
        input.priorityScore,
        input.isHoneypot ? 1 : 0,
        input.goldAnswerJson,
        input.aiGovernanceJson,
      );
      createdChallengeId = Number(info.lastInsertRowid);

      for (const vc of input.verifiedCandidates) {
        const hg = compileRelationalHypergraph({
          source: vc.candCode,
          uri: `rlhf://challenge/${createdChallengeId}/candidate/${vc.label}.${vc.candDialect}`,
          dialect: vc.candDialect,
          formalCert: vc.cert,
        });
        const candInfo = insertCandidate.run(
          createdChallengeId,
          vc.label,
          vc.candCode,
          vc.candDialect,
          vc.artifactId,
          JSON.stringify(vc.cert),
          hg.mInit,
          hg.tokenIds.length,
          JSON.stringify(hg.groups),
        );
        createdCandidates.push({
          id: Number(candInfo.lastInsertRowid),
          label: vc.label,
          mInit: hg.mInit,
          tokenCount: hg.tokenIds.length,
        });
      }
    });

    return {
      challengeId: createdChallengeId,
      candidates: createdCandidates,
    };
  }

  challengeExists(challengeId: number): boolean {
    const row = this.get<{ id: number }>(`SELECT id FROM rlhf_challenges WHERE id = ?`, challengeId);
    return Boolean(row);
  }

  recordChallengeSkipOrFlag(
    challengeId: number,
    userId: number,
    reason: string,
    isFlag: boolean,
  ): { skipCount: number; flagCount: number } {
    let skipCount = 0;
    let flagCount = 0;

    this.transaction(() => {
      this.run(
        `
        INSERT INTO rlhf_challenge_skips (challenge_id, user_id, reason, is_flag)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(challenge_id, user_id) DO UPDATE SET
          reason = excluded.reason,
          is_flag = excluded.is_flag,
          created_at = datetime('now')
        `,
        challengeId,
        userId,
        reason,
        isFlag ? 1 : 0,
      );

      const counts = this.get<{ skip_cnt: number | null; flag_cnt: number | null }>(
        `
        SELECT
          SUM(CASE WHEN is_flag = 0 THEN 1 ELSE 0 END) AS skip_cnt,
          SUM(CASE WHEN is_flag = 1 THEN 1 ELSE 0 END) AS flag_cnt
        FROM rlhf_challenge_skips
        WHERE challenge_id = ?
        `,
        challengeId,
      );

      skipCount = Number(counts?.skip_cnt ?? 0);
      flagCount = Number(counts?.flag_cnt ?? 0);

      this.run(
        `UPDATE rlhf_challenges
         SET skip_count = ?, flag_count = ?, updated_at = datetime('now')
         WHERE id = ?`,
        skipCount,
        flagCount,
        challengeId,
      );
    });

    return { skipCount, flagCount };
  }

  getCandidateForChallenge(candidateId: number, challengeId: number): CandidateDbRow | undefined {
    return this.get<CandidateDbRow>(
      `SELECT * FROM rlhf_candidates WHERE id = ? AND challenge_id = ?`,
      candidateId,
      challengeId,
    );
  }

  hasPriorVerifiedFix(challengeId: number, userId: number): boolean {
    const priorVerified = this.get<{ fixed_formal_cert_json: string | null }>(
      `SELECT fixed_formal_cert_json FROM rlhf_annotations WHERE challenge_id = ? AND user_id = ?`,
      challengeId,
      userId,
    );
    return Boolean(priorVerified?.fixed_formal_cert_json);
  }

  getAnnotatorReputation(userId: number, domain: string): ReputationDbRow | undefined {
    return this.get<ReputationDbRow>(
      `SELECT * FROM rlhf_annotator_reputation WHERE user_id = ? AND domain = ?`,
      userId,
      domain,
    );
  }

  submitAnnotationAndEvaluateConsensus(
    input: SubmitAnnotationInput,
    evaluateConsensus: (
      candidates: CandidateDbRow[],
      annotations: AnnotationDbRow[],
      consensusMinVotes: number,
      agreementThreshold: number,
    ) => ConsensusEvaluationResult,
  ): ConsensusEvaluationResult | undefined {
    let consensusResult: ConsensusEvaluationResult | undefined;
    const { challenge } = input;

    this.transaction(() => {
      this.run(
        `
        INSERT INTO rlhf_annotations (
          challenge_id, user_id, preferred_candidate_id, preference_outcome,
          rationale_tags_json, notes, fixed_code, fixed_formal_cert_json,
          hypergraph_overrides_json, weight, honeypot_passed
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(challenge_id, user_id) DO UPDATE SET
          preferred_candidate_id = excluded.preferred_candidate_id,
          preference_outcome = excluded.preference_outcome,
          rationale_tags_json = excluded.rationale_tags_json,
          notes = excluded.notes,
          fixed_code = excluded.fixed_code,
          fixed_formal_cert_json = excluded.fixed_formal_cert_json,
          hypergraph_overrides_json = excluded.hypergraph_overrides_json,
          weight = excluded.weight,
          honeypot_passed = excluded.honeypot_passed
        `,
        challenge.id,
        input.userId,
        input.preferredCandidateId,
        input.outcome,
        input.rationaleTagsJson,
        input.notes,
        input.fixedCode,
        input.fixedFormalCertJson,
        input.hypergraphOverridesJson,
        input.trustScore,
        input.honeypotPassed,
      );

      this.run(
        `
        INSERT INTO rlhf_annotator_reputation (
          user_id, domain, trust_score, total_annotations,
          honeypot_hits, honeypot_misses, verified_fixes
        ) VALUES (?, ?, ?, 1, ?, ?, ?)
        ON CONFLICT(user_id, domain) DO UPDATE SET
          trust_score = excluded.trust_score,
          total_annotations = rlhf_annotator_reputation.total_annotations + 1,
          honeypot_hits = rlhf_annotator_reputation.honeypot_hits + excluded.honeypot_hits,
          honeypot_misses = rlhf_annotator_reputation.honeypot_misses + excluded.honeypot_misses,
          verified_fixes = rlhf_annotator_reputation.verified_fixes + excluded.verified_fixes,
          updated_at = datetime('now')
        `,
        input.userId,
        challenge.dialect,
        input.trustScore,
        input.honeypotPassed === 1 ? 1 : 0,
        input.honeypotPassed === 0 ? 1 : 0,
        input.hasFixedCert ? 1 : 0,
      );

      let consensusMinVotes = 3;
      let agreementThreshold = 0.75;
      if (challenge.campaign_id != null) {
        const camp = this.get<{ consensus_min_votes: number; consensus_agreement_threshold: number }>(
          `SELECT consensus_min_votes, consensus_agreement_threshold FROM rlhf_campaigns WHERE id = ?`,
          challenge.campaign_id,
        );
        if (camp) {
          consensusMinVotes = Math.max(1, Number(camp.consensus_min_votes) || 3);
          agreementThreshold =
            Number(camp.consensus_agreement_threshold) > 0 && Number(camp.consensus_agreement_threshold) <= 1
              ? Number(camp.consensus_agreement_threshold)
              : 0.75;
        }
        this.run(
          `UPDATE rlhf_campaigns
           SET completed_annotations = (
             SELECT COUNT(*) FROM rlhf_annotations a
             INNER JOIN rlhf_challenges c ON c.id = a.challenge_id
             WHERE c.campaign_id = ?
           ),
           updated_at = datetime('now')
           WHERE id = ?`,
          challenge.campaign_id,
          challenge.campaign_id,
        );
      }

      if (challenge.is_honeypot !== 1 && challenge.consensus_status !== "adjudicated") {
        const allAnns = this.listAnnotationsForChallenge(challenge.id);
        const allCands = this.listCandidatesForChallenge(challenge.id);

        consensusResult = evaluateConsensus(allCands, allAnns, consensusMinVotes, agreementThreshold);

        if (consensusResult.status === "consensus_reached") {
          this.run(
            `UPDATE rlhf_challenges
             SET consensus_status = 'consensus_reached',
                 winning_candidate_id = ?,
                 status = 'resolved',
                 updated_at = datetime('now')
             WHERE id = ?`,
            consensusResult.winningCandidateId,
            challenge.id,
          );
        } else if (consensusResult.status === "needs_adjudication") {
          this.run(
            `UPDATE rlhf_challenges
             SET consensus_status = 'needs_adjudication',
                 winning_candidate_id = NULL,
                 updated_at = datetime('now')
             WHERE id = ?`,
            challenge.id,
          );
        }
      }
    });

    return consensusResult;
  }

  listAdjudicationChallenges(
    params: ListAdjudicationChallengesParams,
  ): Array<{ challenge: ChallengeDbRow; candidates: CandidateDbRow[]; annotations: AnnotationDbRow[] }> {
    const where: string[] = ["c.consensus_status = 'needs_adjudication'"];
    const queryParams: unknown[] = [];

    if (params.spaceId) {
      where.push("c.space_id = ?");
      queryParams.push(params.spaceId);
    }
    if (params.dialect) {
      where.push("c.dialect = ?");
      queryParams.push(params.dialect);
    }
    if (params.campaignId !== undefined) {
      where.push("c.campaign_id = ?");
      queryParams.push(params.campaignId);
    }

    const rows = this.all<ChallengeDbRow>(
      `SELECT c.*
       FROM rlhf_challenges c
       WHERE ${where.join(" AND ")}
       ORDER BY c.priority_score DESC, c.flag_count DESC, c.updated_at DESC, c.id DESC
       LIMIT ?`,
      ...queryParams,
      params.limit,
    );

    const candStmt = this.prepare(`SELECT * FROM rlhf_candidates WHERE challenge_id = ? ORDER BY id ASC`);
    const annStmt = this.prepare(`SELECT * FROM rlhf_annotations WHERE challenge_id = ?`);

    return rows.map((challenge) => ({
      challenge,
      candidates: candStmt.all(challenge.id) as CandidateDbRow[],
      annotations: annStmt.all(challenge.id) as AnnotationDbRow[],
    }));
  }

  getStewardAdjudicationCheck(
    userId: number,
    dialect: string,
  ): { hasConfiguredStewards: boolean; hasCallerRole: boolean } | null {
    try {
      const totalStewardsRow = this.get<{ cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM domain_steward_roles
         WHERE domain IN ('*', ?) AND role IN ('reviewer', 'steward')`,
        dialect,
      );
      const hasConfiguredStewards = Number(totalStewardsRow?.cnt ?? 0) > 0;
      const callerRole = this.get<{ role: string }>(
        `SELECT role FROM domain_steward_roles
         WHERE user_id = ? AND domain IN ('*', ?) AND role IN ('reviewer', 'steward')
         LIMIT 1`,
        userId,
        dialect,
      );
      return {
        hasConfiguredStewards,
        hasCallerRole: Boolean(callerRole),
      };
    } catch {
      // Table may not exist in isolated unit test DBs
      return null;
    }
  }

  candidateBelongsToChallenge(candidateId: number, challengeId: number): boolean {
    const cand = this.get<{ id: number }>(
      `SELECT id FROM rlhf_candidates WHERE id = ? AND challenge_id = ?`,
      candidateId,
      challengeId,
    );
    return Boolean(cand);
  }

  adjudicateChallenge(input: AdjudicateChallengeInput): void {
    this.run(
      `UPDATE rlhf_challenges
       SET consensus_status = 'adjudicated',
           winning_candidate_id = ?,
           adjudicated_by = ?,
           adjudication_notes = ?,
           status = ?,
           updated_at = datetime('now')
       WHERE id = ?`,
      input.winningCandidateId,
      input.adjudicatedBy,
      input.adjudicationNotes,
      input.nextStatus,
      input.challengeId,
    );
  }

  listStewardRoles(domain?: string | undefined): DomainStewardRoleDbRow[] {
    if (domain) {
      return this.all<DomainStewardRoleDbRow>(
        `SELECT * FROM domain_steward_roles WHERE domain IN ('*', ?) ORDER BY created_at DESC`,
        domain,
      );
    }
    return this.all<DomainStewardRoleDbRow>(`SELECT * FROM domain_steward_roles ORDER BY created_at DESC`);
  }

  grantStewardRole(userId: number, domain: string, role: string, grantedBy: number): void {
    this.run(
      `INSERT OR IGNORE INTO domain_steward_roles (user_id, domain, role, granted_by)
       VALUES (?, ?, ?, ?)`,
      userId,
      domain,
      role,
      grantedBy,
    );
  }

  listCampaignsWithCounts(params: ListCampaignsParams): Array<
    CampaignDbRow & {
      challenge_count: number;
      resolved_challenge_count: number;
      needs_adjudication_count: number;
    }
  > {
    const where: string[] = [];
    const queryParams: unknown[] = [];

    if (params.status && params.status !== "all") {
      where.push("camp.status = ?");
      queryParams.push(params.status);
    }
    if (params.dialect) {
      where.push("camp.dialect = ?");
      queryParams.push(params.dialect);
    }

    return this.all<
      CampaignDbRow & {
        challenge_count: number;
        resolved_challenge_count: number;
        needs_adjudication_count: number;
      }
    >(
      `SELECT camp.*,
         (SELECT COUNT(*) FROM rlhf_challenges c WHERE c.campaign_id = camp.id) AS challenge_count,
         (SELECT COUNT(*) FROM rlhf_challenges c WHERE c.campaign_id = camp.id AND c.consensus_status IN ('consensus_reached', 'adjudicated')) AS resolved_challenge_count,
         (SELECT COUNT(*) FROM rlhf_challenges c WHERE c.campaign_id = camp.id AND c.consensus_status = 'needs_adjudication') AS needs_adjudication_count
       FROM rlhf_campaigns camp
       ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
       ORDER BY camp.created_at DESC, camp.id DESC
       LIMIT ?`,
      ...queryParams,
      params.limit,
    );
  }

  getCampaignIdBySlug(slug: string): number | undefined {
    const row = this.get<{ id: number }>(`SELECT id FROM rlhf_campaigns WHERE slug = ?`, slug);
    return row?.id;
  }

  createCampaign(input: CreateCampaignInput): CampaignDbRow {
    const info = this.run(
      `INSERT INTO rlhf_campaigns (
         slug, title, description, dialect, challenge_type,
         target_annotations, consensus_min_votes, consensus_agreement_threshold,
         bounty_points, status, created_by
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      input.slug,
      input.title,
      input.description,
      input.dialect,
      input.challengeType,
      input.targetAnnotations,
      input.consensusMinVotes,
      input.consensusAgreementThreshold,
      input.bountyPoints,
      input.status,
      input.createdBy,
    );

    return this.get<CampaignDbRow>(`SELECT * FROM rlhf_campaigns WHERE id = ?`, info.lastInsertRowid)!;
  }

  getLeaderboardRawRows(domain?: string | undefined): LeaderboardRawRow[] {
    if (domain) {
      return this.all<LeaderboardRawRow>(
        `SELECT r.user_id, u.username, u.display_name, r.domain,
                r.trust_score, r.total_annotations, r.honeypot_hits, r.honeypot_misses, r.verified_fixes
         FROM rlhf_annotator_reputation r
         INNER JOIN users u ON u.id = r.user_id
         WHERE r.domain = ?`,
        domain,
      );
    }
    return this.all<LeaderboardRawRow>(
      `SELECT r.user_id, u.username, u.display_name,
              'all' AS domain,
              CASE WHEN SUM(r.total_annotations) > 0
                THEN SUM(r.trust_score * r.total_annotations) / SUM(r.total_annotations)
                ELSE AVG(r.trust_score)
              END AS trust_score,
              SUM(r.total_annotations) AS total_annotations,
              SUM(r.honeypot_hits) AS honeypot_hits,
              SUM(r.honeypot_misses) AS honeypot_misses,
              SUM(r.verified_fixes) AS verified_fixes
       FROM rlhf_annotator_reputation r
       INNER JOIN users u ON u.id = r.user_id
       GROUP BY r.user_id, u.username, u.display_name`,
    );
  }

  listReputationByUser(userId: number): ReputationDbRow[] {
    return this.all<ReputationDbRow>(
      `SELECT * FROM rlhf_annotator_reputation WHERE user_id = ? ORDER BY total_annotations DESC`,
      userId,
    );
  }

  listChallengesForDatasetExport(
    dialect?: string | undefined,
  ): Array<{ challenge: ChallengeDbRow; candidates: CandidateDbRow[]; annotations: AnnotationDbRow[] }> {
    const challenges = dialect
      ? this.all<ChallengeDbRow>(`SELECT * FROM rlhf_challenges WHERE dialect = ? ORDER BY id ASC`, dialect)
      : this.all<ChallengeDbRow>(`SELECT * FROM rlhf_challenges ORDER BY id ASC`);

    const candStmt = this.prepare(`SELECT * FROM rlhf_candidates WHERE challenge_id = ? ORDER BY id ASC`);
    const annStmt = this.prepare(`SELECT * FROM rlhf_annotations WHERE challenge_id = ?`);

    return challenges.map((challenge) => ({
      challenge,
      candidates: candStmt.all(challenge.id) as CandidateDbRow[],
      annotations: annStmt.all(challenge.id) as AnnotationDbRow[],
    }));
  }

  listChallengesForSftPack(
    dialect?: string | undefined,
  ): Array<{ challenge: SftPackChallengeRow; candidates: CandidateDbRow[]; annotations: AnnotationDbRow[] }> {
    const challenges = dialect
      ? this.all<SftPackChallengeRow>(
          `SELECT c.*, p.like_count AS post_like_count
           FROM rlhf_challenges c
           LEFT JOIN posts p ON p.id = c.post_id
           WHERE LOWER(c.dialect) = ?
           ORDER BY c.id ASC`,
          dialect,
        )
      : this.all<SftPackChallengeRow>(
          `SELECT c.*, p.like_count AS post_like_count
           FROM rlhf_challenges c
           LEFT JOIN posts p ON p.id = c.post_id
           ORDER BY c.id ASC`,
        );

    const candStmt = this.prepare(`SELECT * FROM rlhf_candidates WHERE challenge_id = ? ORDER BY id ASC`);
    const annStmt = this.prepare(`SELECT * FROM rlhf_annotations WHERE challenge_id = ? ORDER BY id ASC`);

    return challenges.map((challenge) => ({
      challenge,
      candidates: candStmt.all(challenge.id) as CandidateDbRow[],
      annotations: annStmt.all(challenge.id) as AnnotationDbRow[],
    }));
  }
}
