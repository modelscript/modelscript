// SPDX-License-Identifier: AGPL-3.0-or-later

import { createModelScriptRlvrVerifier } from "@modelscript/webgpu-slm";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  listLocalGgufModels,
  listLocalModelIndexSync,
  LOCAL_MODELS_STORAGE_KEY,
  nextLocalModelVersion,
  registerLocalGgufModel,
  removeLocalGgufModel,
} from "../src/internal/local-ai-runtime.js";
import {
  buildHarnessRlhfPreferenceUpdate,
  getHarnessDemoPreset,
  type HarnessDemoPresetId,
} from "../src/workbench/panels/harness-demo-presets.js";
import {
  buildRlvrCheckpointBundle,
  computeSha256Hex,
  formatActiveTierLabel,
  formatPackageCorpusBlock,
  parseHubRlvrEnvsPayload,
  parseRegistryPackagesPayload,
  parseRlvrTelemetryEvent,
  resolveStudioTierPillLabel,
  uint8ArrayToBase64,
  validatePulledCheckpointResponse,
  WebGpuSlmStudioSection,
} from "../src/workbench/panels/WebGpuSlmStudioSection.js";

describe("WebGpuSlmStudioSection Stream 2 helpers", () => {
  it("computes SHA-256 hex digest matching Node crypto for GGUF bytes", async () => {
    const sample = new Uint8Array([0x47, 0x47, 0x55, 0x46, 1, 2, 3, 4, 255]);
    const expected = crypto.createHash("sha256").update(sample).digest("hex");
    const result = await computeSha256Hex(sample);
    assert.equal(result.isSha256, true);
    assert.equal(result.hex, expected);
  });

  it("encodes Uint8Array chunks to base64 accurately", () => {
    const sample = new Uint8Array([71, 71, 85, 70, 0, 128, 255]);
    assert.equal(uint8ArrayToBase64(sample), Buffer.from(sample).toString("base64"));
  });

  it("parses GET /api/v1/packages payload up to 15 items and formats corpus blocks", () => {
    const rawPackages = Array.from({ length: 20 }, (_, i) => ({
      name: `@msx/pkg-${i + 1}`,
      latestVersion: `1.0.${i}`,
      language: "modelica",
      description: `Package ${i + 1} description`,
      domains: ["electrical"],
    }));

    const parsed = parseRegistryPackagesPayload({ packages: rawPackages });
    assert.equal(parsed.length, 15);
    assert.equal(parsed[0]?.name, "@msx/pkg-1");
    assert.equal(parsed[0]?.latestVersion, "1.0.0");

    const block = formatPackageCorpusBlock(parsed[0]!, "modelica");
    assert.ok(block.includes("// Package: @msx/pkg-1@1.0.0 (modelica)"));
    assert.ok(block.includes("// Package 1 description"));
  });

  it("parses GET /api/v1/rlvr/envs payload up to 15 Hub RLVR environments", () => {
    const envs = parseHubRlvrEnvsPayload({
      environments: [
        {
          envId: "modelscript/dc-dc-buck-controller",
          version: "1.2.0",
          name: "DC-DC Buck Controller",
          modality: "control",
          languages: ["modelica"],
          description: "Regulate 48V->12V buck output under load steps.",
        },
        {
          envId: "modelscript/cad-bracket-clearance",
          version: "1.0.1",
          name: "Bracket Clearance",
          modality: "cad",
          languages: ["scad"],
        },
      ],
    });
    assert.equal(envs.length, 2);
    assert.equal(envs[0]?.envId, "modelscript/dc-dc-buck-controller");
    assert.equal(envs[0]?.version, "1.2.0");
    assert.equal(envs[1]?.modality, "cad");
  });

  it("versions registered local GGUF models and syncs index to localStorage", async () => {
    const store = new Map<string, string>();
    const prevStorage = (globalThis as { localStorage?: Storage }).localStorage;
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, String(v));
        },
        removeItem: (k: string) => {
          store.delete(k);
        },
        clear: () => store.clear(),
        key: (i: number) => Array.from(store.keys())[i] ?? null,
        get length() {
          return store.size;
        },
      },
    });

    try {
      assert.equal(nextLocalModelVersion("modelica-nano"), "v1");
      const v1 = nextLocalModelVersion("modelica-nano");
      await registerLocalGgufModel({
        modelId: `local-gguf/modelica-nano@${v1}:q4_0`,
        modelName: "modelica-nano (q4_0)",
        ggufBytes: new Uint8Array([0x47, 0x47, 0x55, 0x46]),
        quantFormat: "q4_0",
        createdAtIso: "2026-12-01T05:00:00.000Z",
        version: v1,
        baseName: "modelica-nano",
        stage: "sft",
        dialect: "modelica",
      });

      assert.equal(nextLocalModelVersion("modelica-nano"), "v2");
      const v2 = nextLocalModelVersion("modelica-nano");
      await registerLocalGgufModel({
        modelId: `local-gguf/modelica-nano@${v2}:q4_0`,
        modelName: "modelica-nano (q4_0)",
        ggufBytes: new Uint8Array([0x47, 0x47, 0x55, 0x46, 1, 2]),
        quantFormat: "q4_0",
        createdAtIso: "2026-12-01T05:01:00.000Z",
        version: v2,
        baseName: "modelica-nano",
        stage: "rlvr",
        dialect: "modelica",
        meanReward: 0.92,
      });

      const index = listLocalModelIndexSync();
      assert.equal(index.length, 2);
      assert.equal(index[0]?.version, "v2");
      assert.equal(index[0]?.stage, "rlvr");
      assert.equal(index[0]?.meanReward, 0.92);
      assert.ok(store.get(LOCAL_MODELS_STORAGE_KEY)?.includes("modelica-nano@v2:q4_0"));

      const all = await listLocalGgufModels();
      assert.equal(all.length, 2);

      await removeLocalGgufModel(`local-gguf/modelica-nano@${v1}:q4_0`);
      await removeLocalGgufModel(`local-gguf/modelica-nano@${v2}:q4_0`);
      assert.equal(listLocalModelIndexSync().length, 0);
    } finally {
      if (prevStorage === undefined) {
        delete (globalThis as { localStorage?: Storage }).localStorage;
      } else {
        Object.defineProperty(globalThis, "localStorage", { configurable: true, value: prevStorage });
      }
    }
  });

  it("formats active execution tier labels and builds RlvrCheckpointBundle payloads", () => {
    assert.equal(formatActiveTierLabel("tier0-local"), "Tier 0: Local Browser WebGPU");
    assert.equal(formatActiveTierLabel("tier1-verifier-burst"), "Tier 1: Browser + HPC Verifier Burst");
    assert.equal(formatActiveTierLabel("tier2-headless-hpc"), "Tier 2: Full Headless HPC (Zero-Python)");

    const weights = new Float32Array([0.25, -0.5, 1.0]);
    const bundle = buildRlvrCheckpointBundle({
      recipe: {
        schema: "modelscript.slm-recipe.v1",
        id: "slm-test-nano",
        name: "test-nano",
        target: "browser-webgpu",
        model: {
          mode: "nano-scratch",
          arch: "llama",
          vocabSize: 512,
          dim: 64,
          nLayers: 2,
          nHeads: 4,
          nKvHeads: 2,
          ffnDim: 128,
          seqLen: 64,
        },
        export: {
          format: "gguf-q8_0",
          generateOllamaModelfile: true,
          registerInEditorChat: true,
        },
      },
      modelName: "test-nano",
      dialect: "modelica",
      presetId: "nano-2m",
      backend: "webgpu",
      vramPlannedBytes: 4096,
      savedCheckpoint: {
        version: 1,
        recipeId: "slm-test-nano",
        stage: "rlvr",
        step: 4,
        savedAtIso: "2026-12-07T00:00:00.000Z",
        loss: 0.1234,
        weightsF32: weights,
        vocabTokens: ["<a>", "<b>"],
        metadata: { source: "opfs" },
      },
      pretrainMetrics: null,
      sftMetrics: null,
      rlvrMetrics: { steps: 4, finalLoss: 0.1234, tokensProcessed: 128, elapsedMs: 500, backend: "webgpu" },
      lossHistory: [0.5, 0.25, 0.1234],
      harnessMode: true,
      maxTurns: 6,
      groupSize: 4,
      clipHigh: 0.28,
      compactionTurnInterval: 4,
    });

    assert.equal(bundle.schemaVersion, "1.0.0");
    assert.equal(bundle.recipeId, "slm-test-nano");
    assert.equal(bundle.stage, "rlvr");
    assert.equal(bundle.step, 4);
    assert.equal(bundle.loss, 0.1234);
    assert.equal(bundle.weightsCount, 3);
    assert.ok(typeof bundle.weightsBase64 === "string" && bundle.weightsBase64.length > 0);
    assert.deepEqual(bundle.vocabTokens, ["<a>", "<b>"]);
    assert.deepEqual(bundle.harness, {
      harnessMode: true,
      maxTurns: 6,
      groupSize: 4,
      clipHigh: 0.28,
      compactionTurnInterval: 4,
    });
    assert.equal(bundle.metadata.hasOpfsCheckpoint, true);
  });

  it("formats tier0-hot-reloaded label and parses RLVR telemetry events from SSE strings and JSON polling payloads", () => {
    assert.equal(formatActiveTierLabel("tier0-hot-reloaded"), "Tier 0: Local Browser WebGPU (Hot-Reloaded)");

    const fromSse = parseRlvrTelemetryEvent(
      JSON.stringify({
        step: 7,
        meanReward: 0.845,
        passRate: 0.75,
        gate4PassRate: 0.625,
        status: "running",
      }),
    );
    assert.deepEqual(fromSse, {
      step: 7,
      meanReward: 0.845,
      passRate: 0.75,
      gate4PassRate: 0.625,
      status: "running",
    });

    const fromPoll = parseRlvrTelemetryEvent({
      run: { status: "completed" },
      metrics: [
        { step: 1, meanReward: 0.4, passRate: 0.25, gate4PassRate: 0.2 },
        { step: 4, meanReward: 0.91, passRate: 0.88, gate4PassRate: 0.85 },
      ],
    });
    assert.deepEqual(fromPoll, {
      step: 4,
      meanReward: 0.91,
      passRate: 0.88,
      gate4PassRate: 0.85,
      status: "completed",
    });

    assert.equal(parseRlvrTelemetryEvent("not-json"), null);
    assert.equal(parseRlvrTelemetryEvent({}), null);
    assert.equal(parseRlvrTelemetryEvent({ step: -2, meanReward: 0.5 }), null);
    assert.equal(parseRlvrTelemetryEvent(null), null);
  });

  it("validates GET /api/v1/runs/:runUid/checkpoint payloads before LoRA hot-reload", () => {
    const validBundle = buildRlvrCheckpointBundle({
      recipe: {
        schema: "modelscript.slm-recipe.v1",
        id: "slm-test-nano",
        name: "test-nano",
        target: "browser-webgpu",
        model: {
          mode: "nano-scratch",
          arch: "llama",
          vocabSize: 512,
          dim: 64,
          nLayers: 2,
          nHeads: 4,
          nKvHeads: 2,
          ffnDim: 128,
          seqLen: 64,
        },
        export: {
          format: "gguf-q8_0",
          generateOllamaModelfile: true,
          registerInEditorChat: true,
        },
      },
      modelName: "test-nano",
      dialect: "modelica",
      presetId: "nano-tiny",
      backend: "webgpu",
      vramPlannedBytes: 2048,
      savedCheckpoint: {
        version: 1,
        recipeId: "slm-test-nano",
        stage: "rlvr",
        step: 12,
        savedAtIso: "2026-12-07T05:00:00.000Z",
        loss: 0.08,
        weightsF32: new Float32Array([0.1, 0.2, 0.3]),
      },
      pretrainMetrics: null,
      sftMetrics: null,
      rlvrMetrics: {
        steps: 12,
        finalLoss: 0.08,
        meanLoss: 0.14,
        tokensProcessed: 512,
        elapsedMs: 900,
        meanReward: 0.92,
        passRate: 0.875,
      },
      lossHistory: [0.3, 0.15, 0.08],
      harnessMode: true,
      maxTurns: 6,
      groupSize: 4,
      clipHigh: 0.28,
      compactionTurnInterval: 4,
    });

    const ok = validatePulledCheckpointResponse({
      sha256: "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      checkpointBundle: validBundle,
    });
    assert.ok(ok !== null);
    assert.equal(ok.sha256, "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    assert.equal(ok.checkpointBundle.step, 12);
    assert.equal(ok.checkpointBundle.stage, "rlvr");

    assert.equal(validatePulledCheckpointResponse(null), null);
    assert.equal(validatePulledCheckpointResponse({ sha256: "", checkpointBundle: validBundle }), null);
    assert.equal(
      validatePulledCheckpointResponse({
        sha256: "abc123",
        checkpointBundle: { ...validBundle, schemaVersion: "2.0.0" },
      }),
      null,
    );
    assert.equal(
      validatePulledCheckpointResponse({ sha256: "abc123", checkpointBundle: { ...validBundle, weightsCount: -5 } }),
      null,
    );
  });
});

describe("Harness-native local demo presets, RLHF helper & HPC UI gating", () => {
  it("builds self-contained harness-native presets for all 4 preset IDs including active-editor", async () => {
    const presetIds: HarnessDemoPresetId[] = ["modelica-pid", "spice-buck", "scad-bracket", "active-editor"];
    const customSource = [
      "model ActiveCircuit",
      '  parameter Real R(unit = "") = 10;',
      "  Real v(start = 1.0);",
      "equation",
      "  R * der(v = -v;",
      "end ActiveCircuit;",
    ].join("\n");

    for (const id of presetIds) {
      const preset = getHarnessDemoPreset(id, "modelica", customSource);
      assert.equal(preset.id, id);
      assert.ok(preset.pretrainHarnessCorpus.length >= 2);
      assert.ok(preset.pretrainHarnessCorpus[0]?.includes("<tool_call>"));
      assert.ok(preset.pretrainHarnessCorpus[0]?.includes("<tool_result>"));
      assert.ok(preset.sftHarnessExamples.length >= 1);
      assert.ok(preset.sftHarnessExamples[0]?.completion.includes("<tool_call>"));
      assert.ok(Object.keys(preset.rlvrHarnessPrompt.publicFiles).length >= 1);
      assert.ok(preset.rlvrHarnessPrompt.requiredSymbols.length >= 1);
      assert.ok(preset.liveTestPrompt.length > 0);
      assert.ok(preset.faultedSource.length > 0);

      if (id === "active-editor") {
        assert.equal(preset.faultedSource, customSource);
        assert.equal(preset.dialect, "modelica");
      }

      // Live verifier check: Candidate A must pass 4/4 with higher reward than faultedSource
      const verifier = createModelScriptRlvrVerifier({
        dialect: preset.dialect,
        requiredSymbols: preset.rlvrHarnessPrompt.requiredSymbols,
      });
      const before = await verifier(preset.liveTestPrompt, preset.faultedSource, {
        envId: preset.rlvrHarnessPrompt.envId,
        version: "1.0.0",
        seed: 1,
      });
      const afterA = await verifier(preset.liveTestPrompt, preset.rlhfPairSeed.candidateA.code, {
        envId: preset.rlvrHarnessPrompt.envId,
        version: "1.0.0",
        seed: 2,
      });
      assert.equal(afterA.passedGates, 4, `${id} candidateA should pass all 4 gates`);
      assert.equal(afterA.reward, 1.0, `${id} candidateA should achieve reward 1.0`);
      assert.ok(afterA.reward > before.reward, `${id} candidateA should outscore faultedSource`);
    }

    // Active-editor also adapts to non-modelica dialects cleanly
    const activeScad = getHarnessDemoPreset("active-editor", "scad", "");
    assert.equal(activeScad.dialect, "scad");
    assert.ok("active_part.scad" in activeScad.rlvrHarnessPrompt.publicFiles);
  });

  it("converts pairwise RLHF preference into masked SFT/DPO update examples", () => {
    const preset = getHarnessDemoPreset("modelica-pid", "modelica", "");
    const update = buildHarnessRlhfPreferenceUpdate({
      prompt: preset.rlhfPairSeed.prompt,
      chosen: preset.rlhfPairSeed.candidateA,
      rejected: preset.rlhfPairSeed.candidateB,
    });

    assert.equal(update.chosenId, "A");
    assert.equal(update.rejectedId, "B");
    assert.ok(update.chosenQa.length >= 1);
    assert.equal(update.chosenQa[0]?.compilerVerified, true);
    assert.equal(update.chosenQa[0]?.dialect, "modelica");
    assert.ok(update.chosenQa[0]?.answer.includes("<tool_call>"));
    assert.ok(update.chosenQa[0]?.answer.includes(preset.rlhfPairSeed.candidateA.code));
    assert.equal(
      update.preferenceMargin,
      Number((preset.rlhfPairSeed.candidateA.reward - preset.rlhfPairSeed.candidateB.reward).toFixed(4)),
    );
    assert.ok(update.summary.includes("Preferred Candidate A"));
  });

  it("hides all HPC UI controls by default when hpcModeEnabled is omitted or false", () => {
    assert.equal(resolveStudioTierPillLabel("tier0-local", false, "webgpu"), "Local Browser WebGPU");
    assert.equal(resolveStudioTierPillLabel("tier0-local", false, "wasm-simd"), "Local Browser WASM-SIMD");
    assert.equal(
      resolveStudioTierPillLabel("tier0-hot-reloaded", false, "webgpu"),
      "Local Browser WebGPU (Hot-Reloaded)",
    );
    assert.equal(
      resolveStudioTierPillLabel("tier1-verifier-burst", true, "webgpu"),
      "Tier 1: Browser + HPC Verifier Burst",
    );

    const defaultHtml = renderToStaticMarkup(
      React.createElement(WebGpuSlmStudioSection, {
        dialect: "modelica",
        sourceCode: "model Test\n  Real x;\nequation\n  der(x) = -x;\nend Test;",
        colorMode: "dark",
      }),
    );

    assert.equal(defaultHtml.includes("Scale to HPC (Slurm)"), false);
    assert.equal(defaultHtml.includes("Burst to HPC"), false);
    assert.equal(defaultHtml.includes("Pull &amp; Hot-Reload LoRA"), false);
    assert.ok(defaultHtml.includes('data-testid="load-harness-demo-btn"'));
    assert.ok(defaultHtml.includes("4. Harness RLHF"));
    assert.ok(defaultHtml.includes("5. Export &amp; Live Test"));

    const hpcHtml = renderToStaticMarkup(
      React.createElement(WebGpuSlmStudioSection, {
        dialect: "modelica",
        sourceCode: "model Test\n  Real x;\nequation\n  der(x) = -x;\nend Test;",
        colorMode: "dark",
        hpcModeEnabled: true,
      }),
    );

    assert.ok(hpcHtml.includes("Scale to HPC (Slurm)"));
  });
});
