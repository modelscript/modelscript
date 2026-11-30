// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { validateSlmTrainingRecipe, type SlmTrainingRecipeV1 } from "../src/index.js";

function makeValidNanoRecipe(overrides: Partial<SlmTrainingRecipeV1> = {}): SlmTrainingRecipeV1 {
  return {
    schema: "modelscript.slm-recipe.v1",
    id: "recipe-nano-1",
    name: "Modelica Nano 42M",
    target: "browser-webgpu",
    model: {
      mode: "nano-scratch",
      arch: "llama",
      vocabSize: 4096,
      dim: 512,
      nLayers: 8,
      nHeads: 8,
      nKvHeads: 4,
      ffnDim: 1536,
      seqLen: 1024,
    },
    pretrain: {
      datasetRefs: ["shard://modelica-pretrain-v1"],
      steps: 1000,
      microBatchSize: 2,
      gradAccumSteps: 4,
      lr: 3e-4,
      warmupSteps: 50,
      weightDecay: 0.01,
    },
    sft: {
      qaPackRefs: ["qa://modelica-verified-v1"],
      requireCompilerVerified: true,
      minUpvotes: 2,
      epochs: 2,
      lr: 1e-4,
    },
    rlvr: {
      algorithm: "grpo",
      envRefs: [{ envId: "modelica-dae-env", version: "1.0.0", seedRange: [0, 999] }],
      groupSize: 4,
      maxCompletionTokens: 512,
      klBeta: 0.04,
      steps: 200,
      lr: 5e-5,
    },
    export: {
      format: "gguf-q4_0",
      generateOllamaModelfile: true,
      registerInEditorChat: true,
    },
    ...overrides,
  };
}

describe("SlmTrainingRecipeV1 schema validation", () => {
  it("accepts a valid browser-webgpu nano-scratch recipe and hpc-slurm qlora-base recipe", () => {
    const nanoRes = validateSlmTrainingRecipe(makeValidNanoRecipe());
    assert.equal(nanoRes.valid, true);
    assert.deepEqual(nanoRes.errors, []);

    const qloraRes = validateSlmTrainingRecipe({
      schema: "modelscript.slm-recipe.v1",
      id: "recipe-qlora-1",
      name: "Qwen3 1.7B QLoRA",
      target: "hpc-slurm",
      model: {
        mode: "qlora-base",
        baseModelUri: "hf://Qwen/Qwen3-1.7B",
        quantFormat: "q4_0",
        loraRank: 16,
        loraAlpha: 32,
        targetModules: ["q", "k", "v", "o"],
      },
      export: {
        format: "gguf-lora",
        generateOllamaModelfile: true,
        registerInEditorChat: false,
      },
    });
    assert.equal(qloraRes.valid, true);
    assert.deepEqual(qloraRes.errors, []);
  });

  it("rejects invalid schema, empty identifiers, divisibility/vocab errors, and browser >150M VRAM limit", () => {
    const bad = makeValidNanoRecipe({
      schema: "wrong.v0" as "modelscript.slm-recipe.v1",
      id: "   ",
      name: "",
      target: "browser-webgpu",
      model: {
        mode: "nano-scratch",
        arch: "llama",
        vocabSize: 128,
        dim: 1024,
        nLayers: 24,
        nHeads: 7,
        nKvHeads: 3,
        ffnDim: 4096,
        seqLen: 2048,
      },
      pretrain: {
        datasetRefs: [],
        steps: 10,
        microBatchSize: 1,
        gradAccumSteps: 1,
        lr: 1e-4,
      },
      sft: {
        qaPackRefs: [""],
        requireCompilerVerified: true,
        epochs: 1,
        lr: 1e-4,
      },
      rlvr: {
        algorithm: "reinforce-pp",
        envRefs: [],
        groupSize: 1,
        maxCompletionTokens: 128,
        klBeta: 0.02,
        steps: 50,
        lr: 1e-5,
      },
    });

    const res = validateSlmTrainingRecipe(bad);
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes("modelscript.slm-recipe.v1")));
    assert.ok(res.errors.some((e) => e.includes("'id'")));
    assert.ok(res.errors.some((e) => e.includes("'name'")));
    assert.ok(res.errors.some((e) => e.includes("vocabSize")));
    assert.ok(res.errors.some((e) => e.includes("divisible by 'nHeads'")));
    assert.ok(res.errors.some((e) => e.includes("divisible by 'nKvHeads'")));
    assert.ok(res.errors.some((e) => e.includes("150M")));
    assert.ok(res.errors.some((e) => e.includes("datasetRefs")));
    assert.ok(res.errors.some((e) => e.includes("qaPackRefs")));
    assert.ok(res.errors.some((e) => e.includes("envRefs")));
    assert.ok(res.errors.some((e) => e.includes("groupSize")));
  });

  it("allows >150M nano-scratch models when target is hpc-slurm", () => {
    const hpcRes = validateSlmTrainingRecipe(
      makeValidNanoRecipe({
        target: "hpc-slurm",
        model: {
          mode: "nano-scratch",
          arch: "llama",
          vocabSize: 32000,
          dim: 1024,
          nLayers: 24,
          nHeads: 16,
          nKvHeads: 8,
          ffnDim: 4096,
          seqLen: 2048,
        },
      }),
    );
    assert.equal(hpcRes.valid, true);
  });

  it("rejects qlora-base with loraRank <= 0", () => {
    const res = validateSlmTrainingRecipe({
      schema: "modelscript.slm-recipe.v1",
      id: "recipe-bad-qlora",
      name: "Bad QLoRA",
      target: "browser-webgpu",
      model: {
        mode: "qlora-base",
        baseModelUri: "hf://Qwen/Qwen3-0.6B",
        quantFormat: "q4_0",
        loraRank: 0,
        loraAlpha: 16,
        targetModules: ["q", "v"],
      },
      export: {
        format: "gguf-lora",
        generateOllamaModelfile: false,
        registerInEditorChat: true,
      },
    });
    assert.equal(res.valid, false);
    assert.ok(res.errors.some((e) => e.includes("loraRank")));
  });
});
