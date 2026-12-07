// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared types for the Federated Encyclopedia Wiki, Cross-Space Transclusion Engine,
 * Branched Stack Overflow Q&A, Chatbox Trace Cluster Refinery, and Unified Corpus Compiler.
 */

export type CorpusSplit = "pretrain" | "sft" | "rlvr-train" | "rlvr-eval-heldout";

export type WikiTier = "virtual" | "draft" | "compiled" | "peer_reviewed" | "gold";

export type TransclusionTargetKind = "wiki" | "pkg" | "sft" | "rlvr" | "cite" | "query";

export type TransclusionStatus = "ok" | "broken_anchor" | "missing_target" | "cycle_error" | "split_violation";

export interface WikiArticleRecord {
  slug: string;
  spaceId: string | null;
  spaceNamespace: string | null;
  spaceSlug: string | null;
  filePath: string;
  commitSha: string;
  title: string;
  summary: string | null;
  domain: string;
  bodyMd: string;
  split: CorpusSplit;
  tier: WikiTier;
  license: string;
  tokenCount: number;
  densityScore: number;
  contentSha256: string;
  citations: string[];
  isAiAssisted: boolean;
  updatedAt: string;
}

export interface TransclusionDirective {
  raw: string;
  kind: TransclusionTargetKind;
  ref: string;
  anchor: string | null;
  pinnedVersion: string | null;
  options: Record<string, string>;
  queryParams?: Record<string, string>;
}

export interface ResolvedTransclusionBlock {
  directive: TransclusionDirective;
  status: TransclusionStatus;
  sourceSpace: string | null;
  sourcePath: string | null;
  commitSha: string | null;
  blockSha256: string | null;
  resolvedSplit: CorpusSplit | null;
  resolvedLicense: string | null;
  renderedMd: string;
  deduplicated?: boolean;
  errorMessage?: string;
}

export interface CorpusLockEntry {
  ref: string;
  kind: TransclusionTargetKind;
  anchor: string | null;
  version: string | null;
  commitSha: string;
  blockSha256: string;
  license: string;
  split: CorpusSplit;
}

export interface WikiFirewallCheckResult {
  name: string;
  passed: boolean;
  severity: "error" | "warning" | "info";
  message: string;
}

export interface WikiQualityFirewallReport {
  passed: boolean;
  tokenCount: number;
  densityScore: number;
  checks: WikiFirewallCheckResult[];
  violations: string[];
}

export interface WikiEditProposalResult {
  routedSpace: string | null;
  routedFilePath: string;
  branchName: string;
  ecoId: string | null;
  ecoNumber: number | null;
  firewall: WikiQualityFirewallReport;
  status: "eco_opened" | "firewall_blocked" | "staged_draft";
}

export type QaStatus = "open" | "answered" | "verified" | "graduated";
export type QaBranchOutcome = "verified_solution" | "pitfall_negative" | "open";
export type DpoRole = "chosen" | "rejected" | "neutral";

export interface QaThreadRecord {
  id: string;
  wikiSlug: string | null;
  domain: string;
  spaceId: string | null;
  title: string;
  bodyMd: string;
  mreCode: string | null;
  dialect: string;
  tags: string[];
  status: QaStatus;
  acceptedAnswerId: string | null;
  graduatedCommitSha: string | null;
  graduatedEcoId: string | null;
  authorId: number | null;
  upvotes: number;
  variantCount: number;
  split: CorpusSplit;
  sourceModels: string[];
  createdAt: string;
  updatedAt: string;
}

export interface QaBranchRecord {
  id: string;
  threadId: string;
  parentBranchId: string | null;
  branchTitle: string;
  questionDeltaMd: string;
  answerMd: string;
  codePatch: string | null;
  verificationGate: Record<string, unknown> | null;
  outcome: QaBranchOutcome;
  authorId: number | null;
  upvotes: number;
  createdAt: string;
}

export interface QaAnswerRecord {
  id: string;
  threadId: string;
  branchId: string | null;
  bodyMd: string;
  codePatch: string | null;
  authorId: number | null;
  isAccepted: boolean;
  isCompilerVerified: boolean;
  gateCertificate: Record<string, unknown> | null;
  upvotes: number;
  downvotes: number;
  dpoRole: DpoRole;
  createdAt: string;
}

export type ClusterCurationStatus = "pending" | "in_review" | "published" | "merged" | "dismissed";

export interface ChatDraftQaSpec {
  title: string;
  questionMd: string;
  mreCode: string | null;
  answerMd: string;
  codePatch: string | null;
  branches: Array<{
    branchTitle: string;
    questionDeltaMd: string;
    answerMd: string;
    codePatch?: string | null;
    outcome: QaBranchOutcome;
  }>;
  pitfalls: string[];
  sourceModels: string[];
}

export interface ChatClusterRecord {
  id: string;
  dialect: string | null;
  primaryErrorCode: string | null;
  primarySymbol: string | null;
  wikiSlug: string | null;
  centroidTerms: string[];
  episodeCount: number;
  passRate: number;
  abandonRate: number;
  draftQa: ChatDraftQaSpec | null;
  curationStatus: ClusterCurationStatus;
  canonicalQaId: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface ChatClusterVariantRecord {
  id: number;
  clusterId: string;
  canonicalQaId: string | null;
  branchId: string | null;
  traceId: string;
  redactedPrompt: string;
  redactedResponse: string | null;
  errorContext: string | null;
  outcome: string;
  sourceModel: string | null;
  tenantScope: string;
  allowTrainingOptIn: boolean;
  similarityScore: number;
  createdAt: string;
}

export type CorpusPhase = "pretrain" | "sft" | "dpo" | "rlvr-train" | "rlvr-eval";

export interface CorpusMixtureSpec {
  packageName?: string;
  version?: string;
  phase: CorpusPhase;
  domains?: string[];
  allowedLicenses?: string[];
  minTier?: WikiTier;
  excludeSourceModels?: string[];
  includeRawVariants?: boolean;
  deduplicateTransclusions?: boolean;
}

export interface CorpusDecontaminationReport {
  checkedEvalCount: number;
  candidateCount: number;
  quarantinedCount: number;
  quarantinedIds: string[];
  contaminationRate: number;
  ngramSize: number;
}

export interface CorpusReleaseRecord {
  id: string;
  packageName: string;
  version: string;
  phase: CorpusPhase;
  lockfile: CorpusLockEntry[];
  licenseSummary: Record<string, number>;
  artifactManifest: Record<string, unknown>;
  decontamReport: CorpusDecontaminationReport;
  rowCount: number;
  tokenCount: number;
  createdAt: string;
}
