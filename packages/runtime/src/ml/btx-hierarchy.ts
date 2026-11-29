// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Hierarchical Multi-Quant Branch-Train-MiX (BTX)
 * Dependency Closure Validator, Lazy Derivation Keyer, and Runnability Guard.
 *
 * Browser-safe (zero `node:*` imports). Enforces:
 *   1. Common Seed Coordinate Invariant (`baseSeedCid` ABI match across transitive DAG)
 *   2. Strict `runnable` contract (`btx-expert` & `btx-composite` are non-runnable modules;
 *      only aligned `btx-model` packs may execute inference)
 *   3. Immutable quantized expert payloads (final alignment tunes only FP16 routers,
 *      FP16 group scales, and `W_q` DiskANN projection head)
 *   4. Multi-quant & heterogeneous per-expert quantization (`bipolar-1bit`, `ternary-1.58bit`,
 *      `int2-g128`, `int4-g128`, `int8`, `fp4-e2m1`, `fp8-e4m3`, `bf16`, `fp16`)
 *   5. Diamond dependency deduplication, Level-1 composite cluster router tree synthesis,
 *      upward alignment split propagation, and lazy `(pkg@ver, baseSeedCid, quantProfile)` detection
 */

import { fnv1a32 } from "./hypergraph-compiler.js";
import type {
  BtxDatasetSplitRef,
  BtxManifestSpec,
  BtxQuantProfile,
  BtxSplitKind,
  MlPackageKind,
  MlPackageManifestExtension,
} from "./schemas.js";

export type BtxKernelFamily = "bmma" | "w4a16" | "int8-gemm" | "fp8-tc" | "dense-fp16";

export interface BtxQuantProfileMetadata {
  profile: BtxQuantProfile;
  /** Effective bits per weight including group-128 FP16 scales where applicable. */
  effectiveBitsPerWeight: number;
  /** True when extreme low-bit quantization requires QAT/STE training rather than PTQ from bf16. */
  requiresQat: boolean;
  /** True when a derivation can be lazily quantized from a bf16 master expert without retraining. */
  canDeriveFromBf16Master: boolean;
  /** Execution kernel family dispatched on client/HPC runtimes. */
  kernelFamily: BtxKernelFamily;
  /** Immutable SafeTensors suffix(es) stored in CAS for each expert projection. */
  immutableTensorSuffixes: readonly string[];
  /** Browser WebGPU/WASM execution suitability. */
  browserSupported: boolean;
  /** Native CUDA/HIP/Slurm HPC execution suitability. */
  hpcSupported: boolean;
}

export const BTX_QUANT_PROFILES: Record<BtxQuantProfile, BtxQuantProfileMetadata> = {
  "bipolar-1bit": {
    profile: "bipolar-1bit",
    effectiveBitsPerWeight: 1.125,
    requiresQat: true,
    canDeriveFromBf16Master: false,
    kernelFamily: "bmma",
    immutableTensorSuffixes: ["w_sign"],
    browserSupported: true,
    hpcSupported: true,
  },
  "ternary-1.58bit": {
    profile: "ternary-1.58bit",
    effectiveBitsPerWeight: 2.125,
    requiresQat: true,
    canDeriveFromBf16Master: false,
    kernelFamily: "bmma",
    immutableTensorSuffixes: ["w_sign", "w_mask"],
    browserSupported: true,
    hpcSupported: true,
  },
  "int2-g128": {
    profile: "int2-g128",
    effectiveBitsPerWeight: 2.125,
    requiresQat: true,
    canDeriveFromBf16Master: false,
    kernelFamily: "w4a16",
    immutableTensorSuffixes: ["w_q2"],
    browserSupported: true,
    hpcSupported: true,
  },
  "int4-g128": {
    profile: "int4-g128",
    effectiveBitsPerWeight: 4.125,
    requiresQat: false,
    canDeriveFromBf16Master: true,
    kernelFamily: "w4a16",
    immutableTensorSuffixes: ["w_q4"],
    browserSupported: true,
    hpcSupported: true,
  },
  "fp4-e2m1": {
    profile: "fp4-e2m1",
    effectiveBitsPerWeight: 4.125,
    requiresQat: false,
    canDeriveFromBf16Master: true,
    kernelFamily: "w4a16",
    immutableTensorSuffixes: ["w_fp4"],
    browserSupported: true,
    hpcSupported: true,
  },
  int8: {
    profile: "int8",
    effectiveBitsPerWeight: 8.125,
    requiresQat: false,
    canDeriveFromBf16Master: true,
    kernelFamily: "int8-gemm",
    immutableTensorSuffixes: ["w_q8"],
    browserSupported: true,
    hpcSupported: true,
  },
  "fp8-e4m3": {
    profile: "fp8-e4m3",
    effectiveBitsPerWeight: 8.125,
    requiresQat: false,
    canDeriveFromBf16Master: true,
    kernelFamily: "fp8-tc",
    immutableTensorSuffixes: ["w_fp8"],
    browserSupported: false,
    hpcSupported: true,
  },
  bf16: {
    profile: "bf16",
    effectiveBitsPerWeight: 16.0,
    requiresQat: false,
    canDeriveFromBf16Master: true,
    kernelFamily: "dense-fp16",
    immutableTensorSuffixes: ["w_bf16"],
    browserSupported: false,
    hpcSupported: true,
  },
  fp16: {
    profile: "fp16",
    effectiveBitsPerWeight: 16.0,
    requiresQat: false,
    canDeriveFromBf16Master: true,
    kernelFamily: "dense-fp16",
    immutableTensorSuffixes: ["w_fp16"],
    browserSupported: true,
    hpcSupported: true,
  },
};

export interface OfficialBtxSeedTier {
  id: string;
  packageName: string;
  parameterScale: "0.6B" | "1.5B";
  hiddenSize: number;
  intermediateSize: number;
  numLayers: number;
  defaultTarget: "browser-edge" | "workstation-hpc";
  defaultQuantProfile: BtxQuantProfile;
}

export const OFFICIAL_BTX_SEED_TIERS: readonly OfficialBtxSeedTier[] = [
  {
    id: "seed-0.6b",
    packageName: "@modelscript/seed-0.6b",
    parameterScale: "0.6B",
    hiddenSize: 1024,
    intermediateSize: 3072,
    numLayers: 24,
    defaultTarget: "browser-edge",
    defaultQuantProfile: "bipolar-1bit",
  },
  {
    id: "seed-1.5b",
    packageName: "@modelscript/seed-1.5b",
    parameterScale: "1.5B",
    hiddenSize: 1536,
    intermediateSize: 8960,
    numLayers: 28,
    defaultTarget: "workstation-hpc",
    defaultQuantProfile: "ternary-1.58bit",
  },
];

export type BtxErrorCode =
  | "BTX_ERR_UNALIGNED_MODULE"
  | "BTX_ERR_CYCLE"
  | "BTX_ERR_MISSING_DEPENDENCY"
  | "BTX_ERR_SEED_MISMATCH"
  | "BTX_ERR_RUNNABILITY_CONTRACT"
  | "BTX_ERR_IMMUTABLE_WEIGHTS_VIOLATION"
  | "BTX_ERR_UNSUPPORTED_QUANT_PROFILE"
  | "BTX_ERR_EMPTY_EXPERT_CLOSURE";

export class BtxValidationError extends Error {
  readonly code: BtxErrorCode;

  constructor(code: BtxErrorCode, message: string) {
    super(`[${code}] ${message}`);
    this.name = "BtxValidationError";
    this.code = code;
  }
}

export function isBtxPackageKind(
  kind: MlPackageKind | string | undefined,
): kind is "btx-expert" | "btx-composite" | "btx-model" {
  return kind === "btx-expert" || kind === "btx-composite" || kind === "btx-model";
}

/**
 * Runtime guardrail invoked before loading a BTX package for end-user inference.
 * Refuses `btx-expert` and `btx-composite` modules (`runnable: false`).
 */
export function assertBtxRunnable(
  packageName: string,
  manifest: Pick<MlPackageManifestExtension, "kind" | "btx"> | undefined,
): void {
  if (!manifest) {
    throw new BtxValidationError(
      "BTX_ERR_UNALIGNED_MODULE",
      `Package '${packageName}' has no ML manifest and cannot be executed as a runnable BTX model.`,
    );
  }
  if (manifest.kind === "btx-expert" || manifest.kind === "btx-composite") {
    throw new BtxValidationError(
      "BTX_ERR_UNALIGNED_MODULE",
      `Package '${packageName}' (${manifest.kind}) is a non-runnable composable BTX module; depend on it from a 'btx-model' package to run hierarchical router calibration and final alignment.`,
    );
  }
  if (manifest.kind === "btx-model" && manifest.btx?.runnable !== true) {
    throw new BtxValidationError(
      "BTX_ERR_UNALIGNED_MODULE",
      `Package '${packageName}' is declared as 'btx-model' but 'btx.runnable' is not true (final alignment incomplete).`,
    );
  }
}

export interface BtxDerivationKeyInput {
  packageName: string;
  packageVersion: string;
  datasetShardCids: readonly string[];
  baseSeedCid: string;
  quantProfile: BtxQuantProfile;
}

/**
 * Computes a deterministic, browser-safe content-addressed derivation key
 * uniquely identifying a memoized `(package@version, datasetShards, baseSeedCid, quantProfile)` build.
 */
export function computeBtxDerivationKey(input: BtxDerivationKeyInput): string {
  const sortedShards = [...input.datasetShardCids].sort().join(",");
  const canonical = [
    "btx-deriv-v1",
    input.packageName.trim(),
    input.packageVersion.trim(),
    input.baseSeedCid.trim(),
    input.quantProfile,
    sortedShards,
  ].join("|");
  const h1 = fnv1a32(canonical).toString(16).padStart(8, "0");
  const h2 = fnv1a32(`${canonical}#salt1`).toString(16).padStart(8, "0");
  const h3 = fnv1a32(`${canonical}#salt2`).toString(16).padStart(8, "0");
  const h4 = fnv1a32(`${canonical}#salt3`).toString(16).padStart(8, "0");
  return `btxd_${h1}${h2}${h3}${h4}`;
}

export interface BtxPackageNode {
  /** Canonical package ID (e.g., `"@modelscript/cfd-compressible@1.2.0"`). */
  id: string;
  packageName: string;
  version: string;
  kind: "btx-expert" | "btx-composite" | "btx-model";
  btx: BtxManifestSpec;
  /** Direct BTX dependency node IDs in `nodes` map. */
  dependencies: string[];
  /** Compiled dataset shard CIDs backing this node (for derivation key calculation). */
  datasetShardCids?: string[] | undefined;
  /** Already materialized `(baseSeedCid, quantProfile)` derivations present in CAS. */
  materializedDerivations?:
    Array<{ baseSeedCid: string; quantProfile: BtxQuantProfile; weightCid?: string | undefined }> | undefined;
  /** Estimated single-expert FFN parameter count (defaults to 0.6B FFN ~226M params). */
  estimatedFfnParams?: number | undefined;
}

export interface BtxDiagnostic {
  code: BtxErrorCode;
  severity: "error" | "warning";
  nodeId: string;
  message: string;
}

export interface BtxRoutingTreeNode {
  nodeId: string;
  packageName: string;
  kind: "btx-expert" | "btx-composite" | "btx-model";
  domainId?: string | undefined;
  /** True when this composite pre-trains a Level-1 domain-cluster router over its children. */
  hasL1ClusterRouter: boolean;
  /** Resolved quantization profile for leaf experts. */
  quantProfile?: BtxQuantProfile | undefined;
  children: BtxRoutingTreeNode[];
}

export interface BtxResolvedExpert {
  nodeId: string;
  packageName: string;
  version: string;
  domainId?: string | undefined;
  quantProfile: BtxQuantProfile;
  kernelFamily: BtxKernelFamily;
  derivationKey: string;
  materialized: boolean;
  lazyDerivationAction: "cached" | "ptq-from-bf16" | "qat-ste-train";
  estimatedImmutableBytes: number;
  estimatedTunableScaleBytes: number;
}

export interface BtxPropagatedSplit {
  sourceNodeId: string;
  splitKind: BtxSplitKind;
  spec: BtxDatasetSplitRef;
}

export interface BtxHierarchyValidationResult {
  valid: boolean;
  rootId: string;
  baseSeedCid: string | null;
  runnable: boolean;
  diagnostics: BtxDiagnostic[];
  resolvedExperts: BtxResolvedExpert[];
  /** Node IDs encountered via multiple paths (diamond dependencies) and deduplicated. */
  deduplicatedDiamondIds: string[];
  /** Lazy derivations that must be materialized before linking/alignment can complete. */
  lazyDerivationsNeeded: BtxResolvedExpert[];
  /** Alignment & router calibration splits propagated upward from leaf/composite packages. */
  propagatedAlignmentSplits: BtxPropagatedSplit[];
  /** Hierarchical routing tree (Root -> Composite L1 Cluster Routers -> Leaf Experts). */
  routingTree: BtxRoutingTreeNode | null;
  /** Estimated memory footprint for immutable CAS chunks vs. tunable FP16 overlay. */
  memoryEstimate: {
    immutableExpertBytes: number;
    tunableOverlayBytes: number;
    heterogeneousQuantProfiles: BtxQuantProfile[];
    browserCompatible: boolean;
  };
}

export interface ValidateBtxHierarchyOptions {
  /** Override requested quantization profile for all experts (unless overridden per-expert). */
  targetQuantProfile?: BtxQuantProfile | undefined;
  /** Enforce immutable expert payloads during final alignment (default: true). */
  requireImmutableWeights?: boolean | undefined;
}

const DEFAULT_FFN_PARAMS_06B = 226_492_416; // 24 layers * 3 projections * 1024 * 3072

/**
 * Validates and plans a Hierarchical Multi-Quant BTX package dependency DAG.
 */
export function validateBtxHierarchyClosure(
  rootId: string,
  nodes: Record<string, BtxPackageNode>,
  options: ValidateBtxHierarchyOptions = {},
): BtxHierarchyValidationResult {
  const diagnostics: BtxDiagnostic[] = [];
  const root = nodes[rootId];
  if (!root) {
    diagnostics.push({
      code: "BTX_ERR_MISSING_DEPENDENCY",
      severity: "error",
      nodeId: rootId,
      message: `Root BTX package '${rootId}' not found in dependency graph.`,
    });
    return {
      valid: false,
      rootId,
      baseSeedCid: null,
      runnable: false,
      diagnostics,
      resolvedExperts: [],
      deduplicatedDiamondIds: [],
      lazyDerivationsNeeded: [],
      propagatedAlignmentSplits: [],
      routingTree: null,
      memoryEstimate: {
        immutableExpertBytes: 0,
        tunableOverlayBytes: 0,
        heterogeneousQuantProfiles: [],
        browserCompatible: false,
      },
    };
  }

  const expectedSeedCid = root.btx.baseSeed.baseSeedCid;
  const requireImmutable = options.requireImmutableWeights !== false;
  const perExpertOverrides = root.btx.mixing?.perExpertQuantOverride ?? {};

  // Validate runnability contract on root
  if ((root.kind === "btx-expert" || root.kind === "btx-composite") && root.btx.runnable) {
    diagnostics.push({
      code: "BTX_ERR_RUNNABILITY_CONTRACT",
      severity: "error",
      nodeId: root.id,
      message: `Package '${root.id}' (${root.kind}) must declare 'btx.runnable = false'; only 'btx-model' packages are runnable.`,
    });
  }
  if (root.kind === "btx-model" && !root.btx.runnable) {
    diagnostics.push({
      code: "BTX_ERR_RUNNABILITY_CONTRACT",
      severity: "error",
      nodeId: root.id,
      message: `Package '${root.id}' (btx-model) must declare 'btx.runnable = true'.`,
    });
  }
  if (requireImmutable && root.kind === "btx-model" && root.btx.finalAlignment?.immutableExpertWeights === false) {
    diagnostics.push({
      code: "BTX_ERR_IMMUTABLE_WEIGHTS_VIOLATION",
      severity: "error",
      nodeId: root.id,
      message: `Package '${root.id}' sets 'finalAlignment.immutableExpertWeights = false', violating the immutable CAS expert payload invariant.`,
    });
  }

  const visiting = new Set<string>();
  const visitedOnce = new Set<string>();
  const diamondSet = new Set<string>();
  const expertMap = new Map<string, BtxResolvedExpert>();
  const propagatedSplits: BtxPropagatedSplit[] = [];
  const seenSplitKey = new Set<string>();

  const collectSplits = (node: BtxPackageNode) => {
    if (!node.btx.splits) return;
    const upwardKinds: BtxSplitKind[] = ["router-calib", "alignment-dpo", "alignment-rlvr", "eval-heldout"];
    for (const kind of upwardKinds) {
      const spec = node.btx.splits[kind];
      if (!spec) continue;
      const key = `${node.id}:${kind}:${spec.recordSet}`;
      if (seenSplitKey.has(key)) continue;
      seenSplitKey.add(key);
      propagatedSplits.push({ sourceNodeId: node.id, splitKind: kind, spec });
    }
  };

  const resolveExpertQuant = (node: BtxPackageNode): BtxQuantProfile => {
    const requested =
      perExpertOverrides[node.packageName] ??
      perExpertOverrides[node.id] ??
      options.targetQuantProfile ??
      node.btx.quantization.defaultProfile;
    return requested;
  };

  const dfs = (nodeId: string): BtxRoutingTreeNode | null => {
    if (visiting.has(nodeId)) {
      diagnostics.push({
        code: "BTX_ERR_CYCLE",
        severity: "error",
        nodeId,
        message: `Circular BTX dependency cycle detected involving '${nodeId}'.`,
      });
      return null;
    }

    const node = nodes[nodeId];
    if (!node) {
      diagnostics.push({
        code: "BTX_ERR_MISSING_DEPENDENCY",
        severity: "error",
        nodeId,
        message: `Referenced BTX dependency '${nodeId}' is missing from the resolved lockfile.`,
      });
      return null;
    }

    if (visitedOnce.has(nodeId)) {
      diamondSet.add(nodeId);
    }
    visitedOnce.add(nodeId);

    // Enforce Common Seed Coordinate Invariant
    const nodeSupportsSeed =
      node.btx.baseSeed.baseSeedCid === expectedSeedCid ||
      Boolean(node.btx.lazySeeds?.some((s) => s.baseSeedCid === expectedSeedCid));
    if (!nodeSupportsSeed) {
      diagnostics.push({
        code: "BTX_ERR_SEED_MISMATCH",
        severity: "error",
        nodeId: node.id,
        message: `Seed ABI mismatch on '${node.id}': expected baseSeedCid '${expectedSeedCid}', found '${node.btx.baseSeed.baseSeedCid}'.`,
      });
    }

    // Enforce runnability discipline on non-root modules
    if (nodeId !== rootId && node.btx.runnable) {
      diagnostics.push({
        code: "BTX_ERR_RUNNABILITY_CONTRACT",
        severity: "warning",
        nodeId: node.id,
        message: `Upstream dependency '${node.id}' is marked runnable=true; composable dependencies should be unaligned 'btx-expert' or 'btx-composite' packs to avoid alignment tax.`,
      });
    }

    collectSplits(node);

    visiting.add(nodeId);
    const childTrees: BtxRoutingTreeNode[] = [];
    for (const depId of node.dependencies) {
      const childTree = dfs(depId);
      if (childTree) childTrees.push(childTree);
    }
    visiting.delete(nodeId);

    if (node.kind === "btx-expert") {
      const quantProfile = resolveExpertQuant(node);
      const quantMeta = BTX_QUANT_PROFILES[quantProfile];
      const allowedProfiles = new Set<BtxQuantProfile>([
        node.btx.quantization.defaultProfile,
        ...(node.btx.quantization.supportedProfiles ?? []),
      ]);
      const hasBf16Master =
        allowedProfiles.has("bf16") ||
        Boolean(
          node.materializedDerivations?.some((d) => d.baseSeedCid === expectedSeedCid && d.quantProfile === "bf16"),
        );

      if (!allowedProfiles.has(quantProfile) && !(quantMeta.canDeriveFromBf16Master && hasBf16Master)) {
        diagnostics.push({
          code: "BTX_ERR_UNSUPPORTED_QUANT_PROFILE",
          severity: "error",
          nodeId: node.id,
          message: `Expert '${node.id}' does not support requested quantization profile '${quantProfile}' (supported: ${Array.from(allowedProfiles).join(", ")}).`,
        });
      }

      if (!expertMap.has(node.id)) {
        const derivationKey = computeBtxDerivationKey({
          packageName: node.packageName,
          packageVersion: node.version,
          datasetShardCids: node.datasetShardCids ?? [],
          baseSeedCid: expectedSeedCid,
          quantProfile,
        });
        const materialized = Boolean(
          node.materializedDerivations?.some(
            (d) => d.baseSeedCid === expectedSeedCid && d.quantProfile === quantProfile,
          ),
        );
        const lazyDerivationAction: BtxResolvedExpert["lazyDerivationAction"] = materialized
          ? "cached"
          : quantMeta.canDeriveFromBf16Master && hasBf16Master
            ? "ptq-from-bf16"
            : "qat-ste-train";

        const ffnParams = node.estimatedFfnParams ?? DEFAULT_FFN_PARAMS_06B;
        const estimatedImmutableBytes = Math.ceil((ffnParams * quantMeta.effectiveBitsPerWeight) / 8);
        // Group-128 FP16 scale override (2 bytes per 128 params)
        const estimatedTunableScaleBytes = Math.ceil((ffnParams / 128) * 2);

        expertMap.set(node.id, {
          nodeId: node.id,
          packageName: node.packageName,
          version: node.version,
          domainId: node.btx.domainId,
          quantProfile,
          kernelFamily: quantMeta.kernelFamily,
          derivationKey,
          materialized,
          lazyDerivationAction,
          estimatedImmutableBytes,
          estimatedTunableScaleBytes,
        });
      }

      return {
        nodeId: node.id,
        packageName: node.packageName,
        kind: node.kind,
        domainId: node.btx.domainId,
        hasL1ClusterRouter: false,
        quantProfile,
        children: [],
      };
    }

    return {
      nodeId: node.id,
      packageName: node.packageName,
      kind: node.kind,
      domainId: node.btx.domainId,
      hasL1ClusterRouter:
        node.kind === "btx-composite"
          ? node.btx.mixing?.pretrainL1ClusterRouter !== false
          : node.btx.mixing?.topology === "hierarchical-2level",
      children: childTrees,
    };
  };

  const routingTree = dfs(rootId);
  const resolvedExperts = Array.from(expertMap.values());

  if ((root.kind === "btx-model" || root.kind === "btx-composite") && resolvedExperts.length === 0) {
    diagnostics.push({
      code: "BTX_ERR_EMPTY_EXPERT_CLOSURE",
      severity: "error",
      nodeId: root.id,
      message: `Package '${root.id}' (${root.kind}) resolved zero upstream 'btx-expert' dependencies.`,
    });
  }

  const maxExperts = root.btx.mixing?.maxExperts;
  if (maxExperts !== undefined && resolvedExperts.length > maxExperts) {
    diagnostics.push({
      code: "BTX_ERR_UNSUPPORTED_QUANT_PROFILE",
      severity: "warning",
      nodeId: root.id,
      message: `Resolved ${resolvedExperts.length} experts, exceeding mixing.maxExperts=${maxExperts}; sibling folding will be applied during linking.`,
    });
  }

  const immutableExpertBytes = resolvedExperts.reduce((acc, e) => acc + e.estimatedImmutableBytes, 0);
  // Router gates + W_q projection head (~2 MB baseline) + per-expert tunable FP16 scales
  const tunableOverlayBytes =
    2 * 1024 * 1024 + resolvedExperts.reduce((acc, e) => acc + e.estimatedTunableScaleBytes, 0);
  const heterogeneousQuantProfiles = Array.from(new Set(resolvedExperts.map((e) => e.quantProfile)));
  const browserCompatible = resolvedExperts.every((e) => BTX_QUANT_PROFILES[e.quantProfile].browserSupported);
  const hasErrors = diagnostics.some((d) => d.severity === "error");

  return {
    valid: !hasErrors,
    rootId,
    baseSeedCid: expectedSeedCid,
    runnable: root.kind === "btx-model" && root.btx.runnable === true && !hasErrors,
    diagnostics,
    resolvedExperts,
    deduplicatedDiamondIds: Array.from(diamondSet),
    lazyDerivationsNeeded: resolvedExperts.filter((e) => !e.materialized),
    propagatedAlignmentSplits: propagatedSplits,
    routingTree,
    memoryEstimate: {
      immutableExpertBytes,
      tunableOverlayBytes,
      heterogeneousQuantProfiles,
      browserCompatible,
    },
  };
}
