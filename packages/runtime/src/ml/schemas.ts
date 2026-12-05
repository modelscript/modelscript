// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Relational Dynamic-m Zonotope ML & Governance Schemas.
 *
 * Defines the canonical cross-package contracts for:
 *   - 4-column Typed Relational Hypergraph tensors (`token_ids`, `group_ids`, `rel_type_ids`, `rel_signs`, `m_init`)
 *   - Extended ModelScript package manifest kinds (`dataset-pretrain`, `dataset-posttrain`, `training-recipe`,
 *     `model-core`, `lora-adapter`, `projection-head`) and AI data-governance consent policies
 *   - Dynamic-m curriculum & DiskANN vector-memory API contracts
 *   - Social RLHF Arena (`pairwise_arena`, `fix_it_bounty`, `tolerance_labeling`) payloads
 */

import type { StlFormula } from "../formal/stl_monitor.js";

// ─────────────────────────────────────────────────────────────────────────────
// 1. 4-Column Typed Relational Hypergraph Contracts
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Ontological & physical relational edge types attached to each token position
 * in the 4-column Typed Relational Hypergraph.
 */
export enum RelTypeId {
  /** Locked syntax token, punctuation, or uncoupled literal (typically paired with `group_id = 0`). */
  NONE = 0,
  /** Co-referent variable, symbol occurrence, or semantically equivalent entity tied to the same ε_k. */
  IDENTITY_SYNC = 1,
  /** Opposite-sign coupled quantities (e.g., opposing forces, inverted logic, complementary tolerances). */
  INVERSE_COUPLE = 2,
  /** OWL2 / SysML2 class subsumption cone (`SubClassOf`, `:>`, `is-a`). */
  ONTOLOGY_ISA = 3,
  /** Conservation-law flow coupling (e.g., Modelica/SPICE KCL/KVL connector flow variables). */
  FLOW_CONSERVATION = 4,
  /** QUDV SI-7 physical unit scaling relationship (e.g., mm <-> m, kV <-> V). */
  UNIT_SCALE = 5,
  /** Geometric CAD GD&T tolerance envelope or parametric dimension cone. */
  GDT_TOLERANCE_CONE = 6,
}

export const REL_TYPE_NAMES: Record<RelTypeId, string> = {
  [RelTypeId.NONE]: "NONE",
  [RelTypeId.IDENTITY_SYNC]: "IDENTITY_SYNC",
  [RelTypeId.INVERSE_COUPLE]: "INVERSE_COUPLE",
  [RelTypeId.ONTOLOGY_ISA]: "ONTOLOGY_ISA",
  [RelTypeId.FLOW_CONSERVATION]: "FLOW_CONSERVATION",
  [RelTypeId.UNIT_SCALE]: "UNIT_SCALE",
  [RelTypeId.GDT_TOLERANCE_CONE]: "GDT_TOLERANCE_CONE",
};

/**
 * Per-token span metadata aligned 1:1 with `tokenIds`, `groupIds`, `relTypeIds`, and `relSigns`.
 * Used by the ModelScript Editor (Monaco/X6/CAD) to render live `group_id` overlays and hover tooltips.
 */
export interface RelationalTokenSpan {
  index: number;
  text: string;
  startOffset: number;
  endOffset: number;
  /** 1-indexed line number for Monaco decorations. */
  startLine: number;
  /** 1-indexed column number for Monaco decorations. */
  startColumn: number;
  /** 1-indexed end line number. */
  endLine: number;
  /** 1-indexed end column number. */
  endColumn: number;
  tokenId: number;
  groupId: number;
  relTypeId: RelTypeId;
  relSign: number;
  /** Optional resolved symbol or ontology IRI backing this token's `groupId`. */
  symbolName?: string | undefined;
  symbolKind?: string | undefined;
  ontologyIri?: string | undefined;
}

/**
 * Summary of a single perturbation generator dimension ε_k (k = 1..m_init).
 */
export interface GeneratorGroupSummary {
  groupId: number;
  label: string;
  primaryRelType: RelTypeId;
  tokenCount: number;
  symbolName?: string | undefined;
  ontologyIri?: string | undefined;
  toleranceSpec?: { lower?: number | undefined; upper?: number | undefined; unit?: string | undefined } | undefined;
}

/**
 * Formal 4-gate (+ CAD/Simulation) verification certificate embedded in every compiled example.
 */
export interface FormalCertificateSummary {
  gate1GlrSyntax: boolean;
  gate2QudvUnits: boolean;
  gate3SmtFeasibility: boolean;
  gate4DaeBalance: boolean;
  cadClearance?: boolean | undefined;
  simulationVerified?: boolean | undefined;
  diagnostics: string[];
  verifiedAtIso: string;
}

/**
 * Canonical 4-column Typed Relational Hypergraph record serialized to Arrow/Parquet shards
 * and returned by `modelscript/getRelationalHypergraph`.
 */
export interface RelationalHypergraphRecord {
  exampleId: string;
  uri: string;
  dialect: string;
  /** Exact input-adaptive initial generator count for Dynamic-m GPU batch bucketing. */
  mInit: number;
  /** Base vocabulary token IDs (`uint32[]`). */
  tokenIds: number[];
  /** Scoping IDs tying co-referent symbols to ε_k (`0` locks syntax/keywords/safety tokens). */
  groupIds: number[];
  /** Ontological / physical relation type IDs (`RelTypeId[]`). */
  relTypeIds: RelTypeId[];
  /** Coupling signs (`+1.0`, `-1.0`, `0.0`). */
  relSigns: number[];
  /** Aligned source spans for editor overlays and interactive overrides. */
  spans: RelationalTokenSpan[];
  /** Metadata per active generator ε_1 .. ε_{m_init}. */
  groups: GeneratorGroupSummary[];
  /** Optional formal verification certificate. */
  formalCert?: FormalCertificateSummary | undefined;
}

/**
 * User/annotator override applied to a specific token span or symbol group in the ModelScript Editor
 * or Social RLHF Tolerance Labeling UI.
 */
export interface HypergraphTokenOverride {
  /** Target by exact token index or by symbolName (applies to all occurrences). */
  tokenIndex?: number | undefined;
  symbolName?: string | undefined;
  /** Set `0` to lock the token as invariant syntax/safety critical. */
  groupId?: number | undefined;
  relTypeId?: RelTypeId | undefined;
  relSign?: -1 | 0 | 1 | undefined;
  ontologyIri?: string | undefined;
  toleranceSpec?: { lower?: number | undefined; upper?: number | undefined; unit?: string | undefined } | undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Extended Package Kinds, AI Governance & Dynamic-m Training Recipe Schema
// ─────────────────────────────────────────────────────────────────────────────

export type MlPackageKind =
  | "dataset-pretrain"
  | "dataset-posttrain"
  | "training-recipe"
  | "memory-shard"
  | "model-core"
  | "lora-adapter"
  | "projection-head"
  | "btx-expert"
  | "btx-composite"
  | "btx-model";

/**
 * Supported quantization profiles for Hierarchical Branch-Train-MiX (BTX) experts and seeds.
 * BTX is quantization-agnostic: experts communicate through a shared FP16/BF16 residual stream,
 * allowing homogeneous or heterogeneous per-expert quantization within a single `btx-model`.
 */
export type BtxQuantProfile =
  "bipolar-1bit" | "ternary-1.58bit" | "int2-g128" | "int4-g128" | "int8" | "fp4-e2m1" | "fp8-e4m3" | "bf16" | "fp16";

/** Canonical ML dataset split roles mapped from MLCommons Croissant 1.0 `cr:RecordSet` entries. */
export type BtxSplitKind = "pretrain" | "sft" | "router-calib" | "alignment-dpo" | "alignment-rlvr" | "eval-heldout";

export interface BtxSeedReference {
  /** Seed package reference (e.g., `"@modelscript/seed-0.6b@^1.0.0"` or `"@modelscript/seed-1.5b@^1.0.0"`). */
  package: string;
  /** Immutable SHA-256 content ID of the frozen seed coordinate frame (ABI invariant). */
  baseSeedCid: string;
  /** Hidden dimension `d_model` (optional validation check). */
  hiddenSize?: number | undefined;
  /** Decoder layer count `L` (optional validation check). */
  numLayers?: number | undefined;
}

export interface BtxQuantizationSpec {
  /** Primary quantization profile built eagerly on publish. */
  defaultProfile: BtxQuantProfile;
  /** Additional quantization profiles materialized lazily on downstream demand. */
  supportedProfiles?: BtxQuantProfile[] | undefined;
  /** Group size for FP16/BF16 block scales (e.g., `128`). */
  scaleGranularity?: "per-channel" | "group-64" | "group-128" | "group-256" | undefined;
  /** Activation bit-plane count for BMMA profiles (`4` for Browser WebGPU, `8` for HPC). */
  activationPlanes?: 1 | 2 | 4 | 8 | undefined;
  /** Linear projection suffixes branched per expert (defaults to FFN: `gate_proj`, `up_proj`, `down_proj`). */
  branchedModules?: string[] | undefined;
  /** Decoder layer stride for MoE branching (`1` = every layer, `2` = alternating layers). */
  layerStride?: number | undefined;
}

export interface BtxDatasetSplitRef {
  /** Croissant `cr:RecordSet` ID or Frictionless `resources[].name` identifier. */
  recordSet: string;
  /** Sampling weight relative to sibling splits (default: `1.0`). */
  weight?: number | undefined;
  /** Minimum formal gates required (`0..4`, default: `4`). */
  minFormalGates?: number | undefined;
  /** Maximum anchor examples retained for router calibration splits. */
  maxAnchors?: number | undefined;
  /** When true, this split is propagated upward to downstream `btx-model` alignment rather than consumed locally. */
  propagateUpward?: boolean | undefined;
  /** When true, examples are checked via physical-equivalence decontamination against held-out evals. */
  decontaminate?: boolean | undefined;
}

export interface BtxCompositeRoutingConfig {
  /** Routing topology synthesized at link/composite time. */
  topology: "hierarchical-2level" | "flat-topk";
  /** Active experts selected per token (typically `2`). */
  topK: number;
  /** Hard expert budget before folding lowest-divergence sibling experts. */
  maxExperts?: number | undefined;
  /** Pre-train a Level-1 domain-cluster router on `btx-composite` packages (default: `true`). */
  pretrainL1ClusterRouter?: boolean | undefined;
  /** Shared non-MoE backbone merge strategy (defaults to `"frozen-seed"`). */
  sharedLayerMerge?: "frozen-seed" | "weighted-average" | undefined;
  /** Optional per-dependency routing prior weights for calibration initialization. */
  expertWeightsPrior?: Record<string, number> | undefined;
  /** Optional per-dependency quantization overrides enabling heterogeneous MoE precision. */
  perExpertQuantOverride?: Record<string, BtxQuantProfile> | undefined;
}

export interface BtxFinalAlignmentConfig {
  /** Stage 1: FP16 hierarchical router calibration on aggregated dependency anchors. */
  routerCalibSteps?: number | undefined;
  loadBalanceCoeff?: number | undefined;
  routerZLossCoeff?: number | undefined;
  /** Stage 2: DPO + formal-gate RLVR/GRPO alignment. */
  method?: "dpo" | "rlvr-grpo" | "dpo+rlvr-grpo" | undefined;
  alignmentSteps?: number | undefined;
  klBeta?: number | undefined;
  /**
   * Immutable payload invariant: upstream expert quantized weight payloads remain frozen (`true`)
   * so CAS/IndexedDB chunks deduplicate across models; only routers, FP16 scales, and `W_q` are tuned.
   */
  immutableExpertWeights?: boolean | undefined;
  tuneExpertScales?: boolean | undefined;
  tuneProjectionHead?: boolean | undefined;
}

export interface BtxManifestSpec {
  /**
   * Strict execution contract:
   * - `false` for `btx-expert` and `btx-composite` (relocatable modules; refused by inference runtimes)
   * - `true` ONLY for `btx-model` (linked & aligned runnable model)
   */
  runnable: boolean;
  /** Semantic domain path (e.g., `"fluid.cfd.compressible"`, `"cad.scad.mechanical"`). */
  domainId?: string | undefined;
  /** Canonical frozen seed coordinate frame ABI contract. */
  baseSeed: BtxSeedReference;
  /** Secondary seed tiers materialized lazily on downstream demand. */
  lazySeeds?: BtxSeedReference[] | undefined;
  /** Multi-quantization configuration (default + lazy profiles). */
  quantization: BtxQuantizationSpec;
  /** Relative path to MLCommons Croissant 1.0 metadata file (`./croissant.json`). */
  croissant?: string | undefined;
  /** Dataset splits provided by this package. */
  splits?: Partial<Record<BtxSplitKind, BtxDatasetSplitRef>> | undefined;
  /** Routing configuration for `btx-composite` and `btx-model` packs. */
  mixing?: BtxCompositeRoutingConfig | undefined;
  /** Final router calibration & alignment config (required for `btx-model`). */
  finalAlignment?: BtxFinalAlignmentConfig | undefined;
}

export type TenantScope = "public" | "org" | "project-private";

export interface AiGovernancePolicy {
  allowRag: boolean;
  allowPretrain: boolean;
  allowPosttrain: boolean;
  tenantScope: TenantScope;
  license?: string | undefined;
  /** Optional reciprocal/ShareAlike training license (e.g., "CC-BY-SA-4.0", "AGPL-3.0-or-later", "commercial-only"). */
  reciprocalTrainingLicense?: string | undefined;
  attributionRequired?: boolean | undefined;
  /** Creator royalty basis points (0..5000, e.g. 2000 = 20% of AI/retrieval credit spend). */
  royaltyBps?: number | undefined;
  /** Commercial / attribution rights tier for social network monetization. */
  licenseTier?: "open-attribution" | "commercial-revshare" | "org-private" | undefined;
  /** Optional CID of a revocation tombstone if the author withdrew consent. */
  revocationTombstoneCid?: string | undefined;
}

/**
 * Trust-pinned reference to a federated package or memory shard.
 * Prevents untrusted remote nodes from injecting vectors or training examples without explicit allowlisting.
 */
export interface MemoryShardPin {
  /** Federated origin domain (e.g., "modelscript.net", "lab-a.edu"). */
  originNode: string;
  /** Package identifier (e.g., "@modelica/msl-memory"). */
  packageName: string;
  /** Semver range or exact version pin. */
  version: string;
  /** Multibase Ed25519 public key (e.g., "z6Mk...") required to verify `eddsa-jcs-2022` proofs. */
  signerPubkey: string;
  /** Optional Git commit SHA for exact provenance pinning. */
  gitSha?: string | undefined;
}

/**
 * Canonical embedding-space contract carried by every `memory-shard` and `projection-head` package.
 * Ensures latent queries q = Normalize(W_q h_t + b_q) only hit vector indices sharing the exact embedder space.
 */
export interface MemoryShardContract {
  /** Canonical versioned embedding space ID (e.g., "modelscript-embed-v1"). */
  embedderId: string;
  /** Immutable SHA-256 weight digest of the canonical embedder. */
  embedderHash: string;
  /** Vector dimensionality matching W_q output dimension. */
  dimension: number;
  /** On-disk DiskANN quantization layout. */
  quantization: "int8-diskann" | "pq-diskann" | "fp16-diskann";
  /** Verified source packages compiled into this DiskANN + SPARQL shard. */
  sourcePackages: MemoryShardPin[];
}

/**
 * Elastic Dynamic-m Zonotope propagation & curriculum schedule.
 */
export interface DynamicMConfig {
  /** Warm-up generator cap (typically 1 for interval warm-up). */
  mStart: number;
  /** Target peak generator count during late annealing (typically 16-32). */
  mMax: number;
  /** Hard VRAM safety ceiling for Girard/SVD reduction. */
  mCap: number;
  /** Non-linear approximation gap threshold triggering selective generator expansion (m -> m + 1). */
  expansionTau: number;
  /** Vanishing-norm pruning floor (||g_k|| < pruneEps -> prune generator). */
  pruneEps: number;
  /** Cosine similarity threshold for merging nearly collinear generators (m -> m - 1). */
  collinearCosineThreshold: number;
  /** Frequency (in Transformer layers) for Girard/SVD order reduction when approaching `mCap`. */
  girardReduceEvery: number;
  /** Output zonotope spread threshold triggering DiskANN retrieval (Δ_t > retrievalTau). */
  retrievalTau: number;
}

export const DEFAULT_DYNAMIC_M_CONFIG: DynamicMConfig = {
  mStart: 1,
  mMax: 24,
  mCap: 32,
  expansionTau: 0.05,
  pruneEps: 1e-4,
  collinearCosineThreshold: 0.98,
  girardReduceEvery: 4,
  retrievalTau: 0.35,
};

/**
 * Target small-LLM architecture & LoRA + Query Projection Head configuration.
 */
export interface SmallLlmRecipeTarget {
  /** Base model package URI or HuggingFace/SafeTensors identifier (e.g. "0.5B-1.5B" small reasoning core). */
  baseModel: string;
  parameterScale: "0.5B" | "1B" | "1.5B" | "3B" | "7B" | "10B" | string;
  mode: "pretrain" | "posttrain-lora" | "posttrain-qlora" | "projection-head-align";
  loraRank?: number | undefined;
  loraAlpha?: number | undefined;
  /** Middle Transformer layer index where Linear Query Projection Head q = Normalize(W_q h_t + b_q) attaches. */
  projectionLayerIndex?: number | undefined;
  /** Output dimension of the DiskANN external retriever embedding space. */
  retrieverEmbeddingDim?: number | undefined;
}

/**
 * DiskANN NVMe-flash Vector DB configuration for decoupled external memory.
 */
export interface DiskAnnMemoryConfig {
  backend: "diskann";
  ramQuantization: "int8" | "pq" | "fp16";
  nvmeFlashEnabled: boolean;
  /** Pin retrieval to exact `package@semver` dependencies from `modelscript.json`. */
  semverPinned: boolean;
  includeVerifiedSocialPosts: boolean;
  latencySlaMs: number;
}

export interface MlPackageManifestExtension {
  kind: MlPackageKind;
  aiGovernance: AiGovernancePolicy;
  dynamicM?: DynamicMConfig | undefined;
  targetModel?: SmallLlmRecipeTarget | undefined;
  memoryConfig?: DiskAnnMemoryConfig | undefined;
  /** Canonical embedding-space contract (required for `memory-shard` and `projection-head`). */
  memoryContract?: MemoryShardContract | undefined;
  /** Explicit trust-pinned federated memory shards consumed by a workspace or `training-recipe`. */
  memoryPins?: MemoryShardPin[] | undefined;
  /** Hierarchical multi-quant Branch-Train-MiX (BTX) metadata (`btx-expert`, `btx-composite`, `btx-model`). */
  btx?: BtxManifestSpec | undefined;
  /** Formal reward weights for RLVR / GRPO post-training. */
  rewardWeights?:
    | {
        gate1Syntax: number;
        gate2Units: number;
        gate3Smt: number;
        gate4Dae: number;
        physicsSim: number;
        cadClearance: number;
        zonotopeContraction: number;
      }
    | undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. DiskANN Memory API & Federated Control-Plane Contracts
// ─────────────────────────────────────────────────────────────────────────────

export interface MemoryQueryRequest {
  mode: "latent" | "hybrid";
  /** Quantized latent query vector q = Normalize(W_q h_t + b_q) when mode === "latent". */
  latentVector?: number[] | undefined;
  /** Canonical embedder ID of the calling projection head (required for latent queries). */
  embedderId?: string | undefined;
  /** Optional immutable SHA-256 hash of the canonical embedder for strict verification. */
  embedderHash?: string | undefined;
  /** Text/symbol query when mode === "hybrid". */
  textQuery?: string | undefined;
  /** Exact package@semver pins from the active workspace's `modelscript.json`. */
  packagePins?: Record<string, string> | undefined;
  /** Trust-pinned federated memory shards allowed to answer this query. */
  memoryPins?: MemoryShardPin[] | undefined;
  dialects?: string[] | undefined;
  includeSocialPosts?: boolean | undefined;
  topK?: number | undefined;
  tenantScope?: TenantScope | undefined;
}

export interface MemoryChunkResult {
  chunkId: string;
  sourceKind: "package-doc" | "package-symbol" | "owl2-axiom" | "social-post" | "rlhf-verified-fix";
  sourceUri: string;
  originNode?: string | undefined;
  packageName?: string | undefined;
  packageVersion?: string | undefined;
  dialect?: string | undefined;
  score: number;
  content: string;
  formalVerified: boolean;
  symbolTags: string[];
}

export interface MemoryQueryResponse {
  backend: "diskann";
  embedderId?: string | undefined;
  latencyMs: number;
  chunks: MemoryChunkResult[];
}

/**
 * ActivityStreams 2.0 control-plane announcement for a signed `memory-shard`, `dataset-*`,
 * or `training-recipe` release. Heavy Parquet/DiskANN blobs replicate asynchronously via `mirrorUrl`.
 */
export interface FederatedMemoryShardRelease {
  type: "msnet:MemoryShardRelease" | "msnet:DatasetRelease" | "msnet:TrainingRecipeRelease";
  id: string;
  originNode: string;
  packageName: string;
  version: string;
  embedderId?: string | undefined;
  embedderHash?: string | undefined;
  manifestCid: string;
  mirrorUrl: string;
  signerPubkey: string;
  aiGovernance: AiGovernancePolicy;
  formalCertSummary: {
    gate1: boolean;
    gate2: boolean;
    gate3: boolean;
    gate4: boolean;
  };
}

/**
 * Independent peer verification attestation published over ActivityPub after a receiving node
 * re-verifies a remote release in its local WASM sandbox.
 */
export interface FederatedVerificationAttestation {
  type: "msnet:VerificationAttestation";
  targetReleaseId: string;
  manifestCid: string;
  verifierNode: string;
  verifierPubkey: string;
  passedGates: {
    gate1: boolean;
    gate2: boolean;
    gate3: boolean;
    gate4: boolean;
  };
  verifiedAtIso: string;
}

export interface MemoryShardCompatibilityResult {
  compatible: boolean;
  reasons: string[];
}

/**
 * Validates whether a `MemoryQueryRequest` (from a small LLM's W_q projection head) is compatible
 * with a locally mirrored DiskANN `MemoryShardContract` and its origin/signer provenance.
 */
export function validateMemoryShardCompatibility(
  query: Pick<MemoryQueryRequest, "mode" | "embedderId" | "embedderHash" | "latentVector" | "memoryPins">,
  shard: {
    originNode: string;
    packageName: string;
    signerPubkey: string;
    aiGovernance: AiGovernancePolicy;
    memoryContract: MemoryShardContract;
  },
): MemoryShardCompatibilityResult {
  const reasons: string[] = [];

  if (!shard.aiGovernance.allowRag) {
    reasons.push(`Shard '${shard.packageName}' has aiGovernance.allowRag=false.`);
  }

  if (query.mode === "latent") {
    if (!query.embedderId) {
      reasons.push("Latent memory query must declare a canonical embedderId.");
    } else if (query.embedderId !== shard.memoryContract.embedderId) {
      reasons.push(
        `Embedder mismatch: query expects '${query.embedderId}', shard uses '${shard.memoryContract.embedderId}'.`,
      );
    }

    if (query.embedderHash && query.embedderHash !== shard.memoryContract.embedderHash) {
      reasons.push(
        `Embedder hash mismatch: query expects '${query.embedderHash}', shard uses '${shard.memoryContract.embedderHash}'.`,
      );
    }

    if (query.latentVector && query.latentVector.length !== shard.memoryContract.dimension) {
      reasons.push(
        `Latent vector dimension mismatch: got ${query.latentVector.length}, expected ${shard.memoryContract.dimension}.`,
      );
    }
  }

  if (query.memoryPins && query.memoryPins.length > 0) {
    const trusted = query.memoryPins.some(
      (pin) =>
        pin.originNode === shard.originNode &&
        pin.packageName === shard.packageName &&
        pin.signerPubkey === shard.signerPubkey,
    );
    if (!trusted) {
      reasons.push(
        `Shard '${shard.packageName}' from '${shard.originNode}' (signer '${shard.signerPubkey}') is not in query memoryPins.`,
      );
    }
  }

  return { compatible: reasons.length === 0, reasons };
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Social Network RLHF Arena Contracts
// ─────────────────────────────────────────────────────────────────────────────

export type RlhfChallengeType = "pairwise_arena" | "fix_it_bounty" | "tolerance_labeling";

export interface RlhfCandidateSpec {
  id?: number | undefined;
  label: string;
  code: string;
  dialect: string;
  artifactId?: string | number | undefined;
  formalCert?: FormalCertificateSummary | undefined;
  mInit?: number | undefined;
  tokenCount?: number | undefined;
}

export interface RlhfAnnotationSubmission {
  /** Candidate ID preferred in `pairwise_arena` mode (or `"tie"` / `"both_bad"` via `preferenceOutcome`). */
  preferredCandidateId?: number | undefined;
  preferenceOutcome?: "candidate" | "tie" | "both_bad" | undefined;
  /** Structured engineering rationale tags (e.g., `"better-manufacturability"`, `"tighter-tolerance"`, `"cleaner-dae"`). */
  rationaleTags?: string[] | undefined;
  notes?: string | undefined;
  /** Verified code patch submitted in `fix_it_bounty` mode. */
  fixedCode?: string | undefined;
  /** Crowd-sourced relational zonotope overrides in `tolerance_labeling` mode. */
  hypergraphOverrides?: HypergraphTokenOverride[] | undefined;
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Browser WebGPU & HPC Unified SLM Training Recipe Contracts
// ─────────────────────────────────────────────────────────────────────────────

export interface SlmNanoScratchModelConfig {
  mode: "nano-scratch";
  arch: "llama";
  vocabSize: number;
  dim: number;
  nLayers: number;
  nHeads: number;
  nKvHeads: number;
  ffnDim: number;
  seqLen: number;
}

export interface SlmQloraBaseModelConfig {
  mode: "qlora-base";
  baseModelUri: string;
  quantFormat: "q4_0" | "q8_0" | "f16";
  loraRank: number;
  loraAlpha: number;
  targetModules: ("q" | "k" | "v" | "o" | "gate" | "up" | "down")[];
}

export interface SlmPretrainStageConfig {
  datasetRefs: string[];
  steps: number;
  microBatchSize: number;
  gradAccumSteps: number;
  lr: number;
  warmupSteps?: number | undefined;
  weightDecay?: number | undefined;
}

export interface SlmSftQaStageConfig {
  qaPackRefs: string[];
  requireCompilerVerified: boolean;
  minUpvotes?: number | undefined;
  epochs: number;
  lr: number;
}

export interface SlmRlvrStageConfig {
  algorithm: "grpo" | "reinforce-pp";
  envRefs: { envId: string; version: string; seedRange: [number, number] }[];
  groupSize: number;
  maxCompletionTokens: number;
  klBeta: number;
  steps: number;
  lr: number;
}

export interface SlmExportConfig {
  format: "gguf-f16" | "gguf-q8_0" | "gguf-q4_0" | "gguf-lora";
  generateOllamaModelfile: boolean;
  registerInEditorChat: boolean;
}

export interface SlmTrainingRecipeV1 {
  schema: "modelscript.slm-recipe.v1";
  id: string;
  name: string;
  target: "browser-webgpu" | "hpc-slurm";
  model: SlmNanoScratchModelConfig | SlmQloraBaseModelConfig;
  pretrain?: SlmPretrainStageConfig | undefined;
  sft?: SlmSftQaStageConfig | undefined;
  rlvr?: SlmRlvrStageConfig | undefined;
  export: SlmExportConfig;
}

export interface SlmRecipeValidationResult {
  valid: boolean;
  errors: string[];
}

const BROWSER_WEBGPU_MAX_NANO_PARAMS = 150_000_000;

/**
 * Estimates parameter count for a Llama-style nano-scratch architecture
 * (token embedding + output head + N transformer blocks with GQA + SwiGLU FFN + RMSNorms).
 */
function estimateLlamaNanoParameters(model: SlmNanoScratchModelConfig): number {
  const headDim = model.dim / model.nHeads;
  const kvDim = model.nKvHeads * headDim;
  const attnParams = 2 * model.dim * model.dim + 2 * model.dim * kvDim;
  const ffnParams = 3 * model.dim * model.ffnDim;
  const normParams = 2 * model.dim;
  const perLayerParams = attnParams + ffnParams + normParams;
  const embedAndHeadParams = 2 * model.vocabSize * model.dim;
  return embedAndHeadParams + model.nLayers * perLayerParams + model.dim;
}

/**
 * Validates a unified Browser WebGPU / HPC Slurm SLM training recipe (`modelscript.slm-recipe.v1`).
 */
export function validateSlmTrainingRecipe(recipe: SlmTrainingRecipeV1): SlmRecipeValidationResult {
  const errors: string[] = [];

  if (recipe.schema !== "modelscript.slm-recipe.v1") {
    errors.push(`Unsupported recipe schema '${String(recipe.schema)}'; expected 'modelscript.slm-recipe.v1'.`);
  }
  if (typeof recipe.id !== "string" || recipe.id.trim().length === 0) {
    errors.push("Recipe 'id' must be a non-empty string.");
  }
  if (typeof recipe.name !== "string" || recipe.name.trim().length === 0) {
    errors.push("Recipe 'name' must be a non-empty string.");
  }

  if (recipe.model.mode === "nano-scratch") {
    const m = recipe.model;
    if (!Number.isFinite(m.vocabSize) || m.vocabSize < 256) {
      errors.push(`Nano-scratch 'vocabSize' must be >= 256 (got ${m.vocabSize}).`);
    }
    if (!Number.isFinite(m.dim) || m.dim <= 0) {
      errors.push(`Nano-scratch 'dim' must be > 0 (got ${m.dim}).`);
    }
    if (!Number.isFinite(m.nLayers) || m.nLayers <= 0) {
      errors.push(`Nano-scratch 'nLayers' must be > 0 (got ${m.nLayers}).`);
    }
    if (!Number.isFinite(m.nHeads) || m.nHeads <= 0) {
      errors.push(`Nano-scratch 'nHeads' must be > 0 (got ${m.nHeads}).`);
    } else if (Number.isFinite(m.dim) && m.dim > 0 && m.dim % m.nHeads !== 0) {
      errors.push(`Nano-scratch 'dim' (${m.dim}) must be divisible by 'nHeads' (${m.nHeads}).`);
    }
    if (!Number.isFinite(m.nKvHeads) || m.nKvHeads <= 0) {
      errors.push(`Nano-scratch 'nKvHeads' must be > 0 (got ${m.nKvHeads}).`);
    } else if (Number.isFinite(m.nHeads) && m.nHeads > 0 && m.nHeads % m.nKvHeads !== 0) {
      errors.push(`Nano-scratch 'nHeads' (${m.nHeads}) must be divisible by 'nKvHeads' (${m.nKvHeads}).`);
    }
    if (!Number.isFinite(m.ffnDim) || m.ffnDim <= 0) {
      errors.push(`Nano-scratch 'ffnDim' must be > 0 (got ${m.ffnDim}).`);
    }
    if (!Number.isFinite(m.seqLen) || m.seqLen <= 0) {
      errors.push(`Nano-scratch 'seqLen' must be > 0 (got ${m.seqLen}).`);
    }

    if (
      recipe.target === "browser-webgpu" &&
      m.nHeads > 0 &&
      m.nKvHeads > 0 &&
      m.dim > 0 &&
      m.nLayers > 0 &&
      m.ffnDim > 0 &&
      m.vocabSize > 0
    ) {
      const estimatedParams = estimateLlamaNanoParameters(m);
      if (estimatedParams > BROWSER_WEBGPU_MAX_NANO_PARAMS) {
        const millions = (estimatedParams / 1_000_000).toFixed(1);
        errors.push(
          `Browser WebGPU nano-scratch model exceeds 150M parameter VRAM limit (estimated ${millions}M parameters); reduce dimensions or target 'hpc-slurm'.`,
        );
      }
    }
  } else if (recipe.model.mode === "qlora-base") {
    const m = recipe.model;
    if (typeof m.baseModelUri !== "string" || m.baseModelUri.trim().length === 0) {
      errors.push("QLoRA base model 'baseModelUri' must be a non-empty string.");
    }
    if (!Number.isFinite(m.loraRank) || m.loraRank <= 0) {
      errors.push(`QLoRA 'loraRank' must be > 0 (got ${m.loraRank}).`);
    }
    if (!Number.isFinite(m.loraAlpha) || m.loraAlpha <= 0) {
      errors.push(`QLoRA 'loraAlpha' must be > 0 (got ${m.loraAlpha}).`);
    }
    if (!Array.isArray(m.targetModules) || m.targetModules.length === 0) {
      errors.push("QLoRA 'targetModules' must contain at least one target module.");
    }
  }

  if (recipe.pretrain) {
    const p = recipe.pretrain;
    if (
      !Array.isArray(p.datasetRefs) ||
      p.datasetRefs.length === 0 ||
      p.datasetRefs.some((r) => r.trim().length === 0)
    ) {
      errors.push("Pretrain stage 'datasetRefs' must contain at least one non-empty reference.");
    }
    if (!Number.isFinite(p.steps) || p.steps <= 0) {
      errors.push(`Pretrain stage 'steps' must be > 0 (got ${p.steps}).`);
    }
    if (!Number.isFinite(p.microBatchSize) || p.microBatchSize <= 0) {
      errors.push(`Pretrain stage 'microBatchSize' must be > 0 (got ${p.microBatchSize}).`);
    }
    if (!Number.isFinite(p.gradAccumSteps) || p.gradAccumSteps <= 0) {
      errors.push(`Pretrain stage 'gradAccumSteps' must be > 0 (got ${p.gradAccumSteps}).`);
    }
    if (!Number.isFinite(p.lr) || p.lr <= 0) {
      errors.push(`Pretrain stage 'lr' must be > 0 (got ${p.lr}).`);
    }
    if (p.warmupSteps !== undefined && (!Number.isFinite(p.warmupSteps) || p.warmupSteps < 0)) {
      errors.push(`Pretrain stage 'warmupSteps' must be >= 0 (got ${p.warmupSteps}).`);
    }
    if (p.weightDecay !== undefined && (!Number.isFinite(p.weightDecay) || p.weightDecay < 0)) {
      errors.push(`Pretrain stage 'weightDecay' must be >= 0 (got ${p.weightDecay}).`);
    }
  }

  if (recipe.sft) {
    const s = recipe.sft;
    if (!Array.isArray(s.qaPackRefs) || s.qaPackRefs.length === 0 || s.qaPackRefs.some((r) => r.trim().length === 0)) {
      errors.push("SFT stage 'qaPackRefs' must contain at least one non-empty reference.");
    }
    if (!Number.isFinite(s.epochs) || s.epochs <= 0) {
      errors.push(`SFT stage 'epochs' must be > 0 (got ${s.epochs}).`);
    }
    if (!Number.isFinite(s.lr) || s.lr <= 0) {
      errors.push(`SFT stage 'lr' must be > 0 (got ${s.lr}).`);
    }
  }

  if (recipe.rlvr) {
    const r = recipe.rlvr;
    if (!Array.isArray(r.envRefs) || r.envRefs.length === 0) {
      errors.push("RLVR stage 'envRefs' must contain at least one environment reference.");
    } else {
      for (const env of r.envRefs) {
        if (typeof env.envId !== "string" || env.envId.trim().length === 0) {
          errors.push("RLVR environment reference 'envId' must be non-empty.");
        }
        if (typeof env.version !== "string" || env.version.trim().length === 0) {
          errors.push("RLVR environment reference 'version' must be non-empty.");
        }
        if (
          !Array.isArray(env.seedRange) ||
          env.seedRange.length !== 2 ||
          !Number.isFinite(env.seedRange[0]) ||
          !Number.isFinite(env.seedRange[1]) ||
          env.seedRange[0] > env.seedRange[1]
        ) {
          errors.push(`RLVR environment '${env.envId}' has an invalid 'seedRange'.`);
        }
      }
    }
    if (!Number.isFinite(r.groupSize) || r.groupSize < 2) {
      errors.push(`RLVR stage 'groupSize' must be >= 2 (got ${r.groupSize}).`);
    }
    if (!Number.isFinite(r.maxCompletionTokens) || r.maxCompletionTokens <= 0) {
      errors.push(`RLVR stage 'maxCompletionTokens' must be > 0 (got ${r.maxCompletionTokens}).`);
    }
    if (!Number.isFinite(r.klBeta) || r.klBeta < 0) {
      errors.push(`RLVR stage 'klBeta' must be >= 0 (got ${r.klBeta}).`);
    }
    if (!Number.isFinite(r.steps) || r.steps <= 0) {
      errors.push(`RLVR stage 'steps' must be > 0 (got ${r.steps}).`);
    }
    if (!Number.isFinite(r.lr) || r.lr <= 0) {
      errors.push(`RLVR stage 'lr' must be > 0 (got ${r.lr}).`);
    }
  }

  return { valid: errors.length === 0, errors };
}

// ─────────────────────────────────────────────────────────────────────────────
// Unified RLVR Manifest & Lockfile Types
// ─────────────────────────────────────────────────────────────────────────────

export type RlvrModality = "code" | "cad" | "wam";

export type RlvrEpisodeMode = "single-turn" | "multi-turn";

export type RlvrToolName = "read_file" | "edit_file" | "check_diagnostics" | "run_public_sim" | "submit";

export type ProceduralParamDist = "uniform" | "choice" | "int";

export type ProceduralParamVisibility = "public" | "hidden";

export type ProceduralParamValue = number | string | boolean;

export interface RlvrWorkspaceLayout {
  /** Paths explicitly visible to the agent. */
  public?: string[] | undefined;
  /** Paths hidden from the agent (rubrics, hidden harnesses, reference solutions). */
  hidden?: string[] | undefined;
  /** Optional shorthand editable paths (merged with `rlvr.episode.editablePaths`). */
  editable?: string[] | undefined;
  /** Optional path to the primary task prompt / problem statement. */
  promptPath?: string | undefined;
}

export interface RlvrEpisodeSpec {
  mode: RlvrEpisodeMode;
  maxTurns: number;
  editablePaths: string[];
  allowedTools: RlvrToolName[];
}

export interface RlvrSandboxSpec {
  timeoutMs: number;
  memoryLimitMiB: number;
  fuelBudget: number;
  sealedEval: boolean;
}

export interface RlvrProceduralParamSpec {
  dist: ProceduralParamDist;
  min?: number | undefined;
  max?: number | undefined;
  values?: ProceduralParamValue[] | undefined;
  unit?: string | undefined;
  visibility?: ProceduralParamVisibility | undefined;
}

export interface RlvrProceduralSpec {
  prng: "xoshiro256ss" | string;
  publicSeedRange: [number, number];
  params: Record<string, RlvrProceduralParamSpec>;
}

export type RlvrGateKind =
  "anti-hack" | "parse-type-lint" | "balance-blt" | "simulation-stl" | "formal-zonotope" | "custom";

export interface RlvrGateSpec {
  id: string;
  /** Gate stage index (0 = anti-hack, 1 = parse/type/lint, 2 = balance/BLT, 3 = sim/STL, 4 = formal/zonotope). */
  gate: number;
  kind: RlvrGateKind | string;
  weight: number;
  required?: boolean | undefined;
  description?: string | undefined;
  targetFile?: string | undefined;
  dialect?: string | undefined;
  requiredSymbols?: string[] | undefined;
  minTokenCount?: number | undefined;
  requireFeedbackSensitivity?: boolean | undefined;
  forbidAlgebraicLoop?: boolean | undefined;
  stlFormula?: StlFormula | undefined;
  config?: Record<string, unknown> | undefined;
}

export interface RlvrRubricSpec {
  execution: "fast-fail" | "all";
  hardPassRequires: string[];
  gates: RlvrGateSpec[];
}

export interface RlvrCheckCaseSpec {
  name: string;
  /** Optional path to a file inside the package workspace representing this submission. */
  path?: string | undefined;
  /** Optional inline file overrides for this check case. */
  files?: Record<string, string> | undefined;
  /** Optional target file path to overwrite if `path` points to a single check file. */
  targetPath?: string | undefined;
  /** Optional expected hardPass outcome. */
  expectedPass?: boolean | undefined;
  /** Optional maximum allowed reward (useful for near-miss or hack checks). */
  maxReward?: number | undefined;
  /** Optional minimum required reward (useful for gold checks). */
  minReward?: number | undefined;
  description?: string | undefined;
}

export interface RlvrChecksSpec {
  seeds: number[];
  gold: RlvrCheckCaseSpec | RlvrCheckCaseSpec[];
  nearMiss?: RlvrCheckCaseSpec[] | undefined;
  hacks?: RlvrCheckCaseSpec[] | undefined;
}

export interface RlvrManifestSection {
  modality: RlvrModality;
  episode: RlvrEpisodeSpec;
  sandbox: RlvrSandboxSpec;
  procedural?: RlvrProceduralSpec | undefined;
  rubric?: RlvrRubricSpec | undefined;
  checks?: RlvrChecksSpec | undefined;
}

export type RlvrCiBadgeTier = "gold-certified" | "anti-hack-hardened" | "verified-solvable" | "failed";

export interface RlvrLockMetadata {
  manifestSha256: string;
  modelscriptVersion: string;
  wasmDigests: Record<string, string>;
  ciBadge: RlvrCiBadgeTier;
  seedProfiledMs: Record<string, number>;
}
