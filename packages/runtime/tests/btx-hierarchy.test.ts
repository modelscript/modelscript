// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  assertBtxRunnable,
  BTX_QUANT_PROFILES,
  BtxValidationError,
  computeBtxDerivationKey,
  OFFICIAL_BTX_SEED_TIERS,
  validateBtxHierarchyClosure,
  type BtxPackageNode,
} from "../src/index.js";

const SEED_06B_CID = "sha256:seed06b_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SEED_15B_CID = "sha256:seed15b_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function makeBaseGraph(): Record<string, BtxPackageNode> {
  return {
    "@modelscript/math-pde@1.0.0": {
      id: "@modelscript/math-pde@1.0.0",
      packageName: "@modelscript/math-pde",
      version: "1.0.0",
      kind: "btx-expert",
      dependencies: [],
      datasetShardCids: ["sha256:pde_shard_1"],
      materializedDerivations: [{ baseSeedCid: SEED_06B_CID, quantProfile: "bipolar-1bit" }],
      btx: {
        runnable: false,
        domainId: "math.pde",
        baseSeed: { package: "@modelscript/seed-0.6b@^1.0.0", baseSeedCid: SEED_06B_CID },
        lazySeeds: [{ package: "@modelscript/seed-1.5b@^1.0.0", baseSeedCid: SEED_15B_CID }],
        quantization: {
          defaultProfile: "bipolar-1bit",
          supportedProfiles: ["bipolar-1bit", "ternary-1.58bit", "int4-g128", "bf16"],
        },
        splits: {
          pretrain: { recordSet: "pde_pretrain", minFormalGates: 4 },
          "router-calib": { recordSet: "pde_router_anchors", maxAnchors: 256 },
          "alignment-rlvr": { recordSet: "pde_rlvr_verifiers", propagateUpward: true },
        },
      },
    },
    "@modelscript/cfd-fvm@1.2.0": {
      id: "@modelscript/cfd-fvm@1.2.0",
      packageName: "@modelscript/cfd-fvm",
      version: "1.2.0",
      kind: "btx-expert",
      dependencies: ["@modelscript/math-pde@1.0.0"],
      datasetShardCids: ["sha256:cfd_shard_1"],
      materializedDerivations: [{ baseSeedCid: SEED_06B_CID, quantProfile: "bf16" }],
      btx: {
        runnable: false,
        domainId: "fluid.cfd.fvm",
        baseSeed: { package: "@modelscript/seed-0.6b@^1.0.0", baseSeedCid: SEED_06B_CID },
        quantization: {
          defaultProfile: "bf16",
          supportedProfiles: ["bf16", "int4-g128", "fp8-e4m3", "ternary-1.58bit"],
        },
        splits: {
          "router-calib": { recordSet: "cfd_router_anchors", maxAnchors: 512 },
          "alignment-dpo": { recordSet: "cfd_dpo_pairs", propagateUpward: true },
        },
      },
    },
    "@modelscript/scad-cad@1.1.0": {
      id: "@modelscript/scad-cad@1.1.0",
      packageName: "@modelscript/scad-cad",
      version: "1.1.0",
      kind: "btx-expert",
      dependencies: ["@modelscript/math-pde@1.0.0"],
      datasetShardCids: ["sha256:cad_shard_1"],
      materializedDerivations: [{ baseSeedCid: SEED_06B_CID, quantProfile: "ternary-1.58bit" }],
      btx: {
        runnable: false,
        domainId: "cad.scad",
        baseSeed: { package: "@modelscript/seed-0.6b@^1.0.0", baseSeedCid: SEED_06B_CID },
        quantization: {
          defaultProfile: "ternary-1.58bit",
          supportedProfiles: ["ternary-1.58bit", "bipolar-1bit", "int4-g128"],
        },
        splits: {
          "router-calib": { recordSet: "cad_router_anchors", maxAnchors: 256 },
        },
      },
    },
    "@modelscript/thermo-fluid@2.0.0": {
      id: "@modelscript/thermo-fluid@2.0.0",
      packageName: "@modelscript/thermo-fluid",
      version: "2.0.0",
      kind: "btx-composite",
      dependencies: ["@modelscript/cfd-fvm@1.2.0", "@modelscript/math-pde@1.0.0"],
      btx: {
        runnable: false,
        domainId: "physics.thermo_fluid",
        baseSeed: { package: "@modelscript/seed-0.6b@^1.0.0", baseSeedCid: SEED_06B_CID },
        quantization: { defaultProfile: "bipolar-1bit" },
        mixing: {
          topology: "hierarchical-2level",
          topK: 2,
          pretrainL1ClusterRouter: true,
        },
      },
    },
    "@modelscript/propulsion-copilot@1.0.0": {
      id: "@modelscript/propulsion-copilot@1.0.0",
      packageName: "@modelscript/propulsion-copilot",
      version: "1.0.0",
      kind: "btx-model",
      dependencies: ["@modelscript/thermo-fluid@2.0.0", "@modelscript/scad-cad@1.1.0"],
      btx: {
        runnable: true,
        domainId: "aerospace.propulsion",
        baseSeed: { package: "@modelscript/seed-0.6b@^1.0.0", baseSeedCid: SEED_06B_CID },
        quantization: { defaultProfile: "bipolar-1bit" },
        mixing: {
          topology: "hierarchical-2level",
          topK: 2,
          maxExperts: 16,
          perExpertQuantOverride: {
            "@modelscript/cfd-fvm": "int4-g128",
          },
        },
        finalAlignment: {
          routerCalibSteps: 800,
          method: "dpo+rlvr-grpo",
          alignmentSteps: 1200,
          immutableExpertWeights: true,
          tuneExpertScales: true,
          tuneProjectionHead: true,
        },
      },
    },
  };
}

describe("Hierarchical Multi-Quant BTX Closure & Guardrails", () => {
  it("exposes multi-quant profiles and two official platform seed tiers", () => {
    assert.equal(OFFICIAL_BTX_SEED_TIERS.length, 2);
    assert.equal(BTX_QUANT_PROFILES["bipolar-1bit"].kernelFamily, "bmma");
    assert.equal(BTX_QUANT_PROFILES["ternary-1.58bit"].kernelFamily, "bmma");
    assert.equal(BTX_QUANT_PROFILES["int4-g128"].canDeriveFromBf16Master, true);
    assert.equal(BTX_QUANT_PROFILES["fp8-e4m3"].hpcSupported, true);
    assert.equal(BTX_QUANT_PROFILES["fp8-e4m3"].browserSupported, false);
  });

  it("refuses inference execution on btx-expert and btx-composite modules", () => {
    const graph = makeBaseGraph();
    assert.throws(
      () =>
        assertBtxRunnable("@modelscript/thermo-fluid", {
          kind: "btx-composite",
          btx: graph["@modelscript/thermo-fluid@2.0.0"]!.btx,
        }),
      (err: unknown) => err instanceof BtxValidationError && err.code === "BTX_ERR_UNALIGNED_MODULE",
    );

    assert.doesNotThrow(() =>
      assertBtxRunnable("@modelscript/propulsion-copilot", {
        kind: "btx-model",
        btx: graph["@modelscript/propulsion-copilot@1.0.0"]!.btx,
      }),
    );
  });

  it("validates heterogeneous multi-quant DAG, deduplicates diamonds, synthesizes L1 cluster routing, and identifies lazy PTQ derivations", () => {
    const graph = makeBaseGraph();
    const res = validateBtxHierarchyClosure("@modelscript/propulsion-copilot@1.0.0", graph);

    assert.equal(res.valid, true);
    assert.equal(res.runnable, true);
    assert.equal(res.baseSeedCid, SEED_06B_CID);

    // 3 unique experts despite @modelscript/math-pde appearing in multiple paths
    assert.equal(res.resolvedExperts.length, 3);
    assert.ok(res.deduplicatedDiamondIds.includes("@modelscript/math-pde@1.0.0"));

    // Heterogeneous quant profiles: bipolar-1bit, int4-g128 (derived from bf16), ternary-1.58bit
    assert.deepEqual([...res.memoryEstimate.heterogeneousQuantProfiles].sort(), [
      "bipolar-1bit",
      "int4-g128",
      "ternary-1.58bit",
    ]);
    assert.equal(res.memoryEstimate.browserCompatible, true);

    // @modelscript/cfd-fvm requested int4-g128 while only bf16 is materialized -> lazy ptq-from-bf16
    assert.equal(res.lazyDerivationsNeeded.length, 1);
    assert.equal(res.lazyDerivationsNeeded[0]!.packageName, "@modelscript/cfd-fvm");
    assert.equal(res.lazyDerivationsNeeded[0]!.lazyDerivationAction, "ptq-from-bf16");

    // Upward propagated splits include DPO, RLVR, and router-calib anchors
    assert.ok(res.propagatedAlignmentSplits.some((s) => s.splitKind === "alignment-dpo"));
    assert.ok(res.propagatedAlignmentSplits.some((s) => s.splitKind === "alignment-rlvr"));
    assert.ok(res.propagatedAlignmentSplits.filter((s) => s.splitKind === "router-calib").length === 3);

    // Level-1 composite cluster router preserved in routingTree
    const compositeChild = res.routingTree?.children.find((c) => c.packageName === "@modelscript/thermo-fluid");
    assert.equal(compositeChild?.hasL1ClusterRouter, true);
  });

  it("rejects baseSeedCid mismatches and immutable weight violations", () => {
    const graph = makeBaseGraph();
    graph["@modelscript/scad-cad@1.1.0"]!.btx.baseSeed.baseSeedCid = SEED_15B_CID;
    graph["@modelscript/propulsion-copilot@1.0.0"]!.btx.finalAlignment!.immutableExpertWeights = false;

    const res = validateBtxHierarchyClosure("@modelscript/propulsion-copilot@1.0.0", graph);
    assert.equal(res.valid, false);
    assert.equal(res.runnable, false);
    assert.ok(res.diagnostics.some((d) => d.code === "BTX_ERR_SEED_MISMATCH"));
    assert.ok(res.diagnostics.some((d) => d.code === "BTX_ERR_IMMUTABLE_WEIGHTS_VIOLATION"));
  });

  it("computes deterministic order-independent derivation keys", () => {
    const k1 = computeBtxDerivationKey({
      packageName: "@modelscript/cfd-fvm",
      packageVersion: "1.2.0",
      datasetShardCids: ["sha256:b", "sha256:a"],
      baseSeedCid: SEED_06B_CID,
      quantProfile: "int4-g128",
    });
    const k2 = computeBtxDerivationKey({
      packageName: "@modelscript/cfd-fvm",
      packageVersion: "1.2.0",
      datasetShardCids: ["sha256:a", "sha256:b"],
      baseSeedCid: SEED_06B_CID,
      quantProfile: "int4-g128",
    });
    const k3 = computeBtxDerivationKey({
      packageName: "@modelscript/cfd-fvm",
      packageVersion: "1.2.0",
      datasetShardCids: ["sha256:a", "sha256:b"],
      baseSeedCid: SEED_06B_CID,
      quantProfile: "bipolar-1bit",
    });
    assert.equal(k1, k2);
    assert.notEqual(k1, k3);
  });
});
