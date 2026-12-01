// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SlmTrainingRecipeV1 } from "@modelscript/runtime";
import assert from "node:assert/strict";
import {
  createTrainerWorkerHandler,
  loadSlmWasm,
  type SlmExportArtifacts,
  type TrainerWorkerResponse,
  type TrainerWorkerStageResult,
} from "../src/index.js";

const TEST_RECIPE: SlmTrainingRecipeV1 = {
  schema: "modelscript.slm-recipe.v1",
  id: "test-standalone-stages",
  name: "Test Standalone Nano Stages",
  target: "browser-webgpu",
  model: {
    mode: "nano-scratch",
    arch: "llama",
    vocabSize: 320,
    dim: 32,
    nLayers: 1,
    nHeads: 2,
    nKvHeads: 1,
    ffnDim: 64,
    seqLen: 24,
  },
  pretrain: {
    datasetRefs: ["@modelscript/corpus-modelica-nano@0.1.0"],
    steps: 3,
    microBatchSize: 1,
    gradAccumSteps: 1,
    lr: 0.001,
  },
  sft: {
    qaPackRefs: ["@modelscript/sft-modelica-qa-nano@0.1.0"],
    requireCompilerVerified: true,
    minUpvotes: 1,
    epochs: 1,
    lr: 0.0005,
  },
  rlvr: {
    algorithm: "grpo",
    envRefs: [{ envId: "modelscript/modelica-pid-control@1.0.0", version: "1.0.0", seedRange: [1, 10] }],
    groupSize: 2,
    maxCompletionTokens: 12,
    klBeta: 0.02,
    steps: 2,
    lr: 0.0002,
  },
  export: {
    format: "gguf-q4_0",
    generateOllamaModelfile: true,
    registerInEditorChat: true,
  },
};

async function main(): Promise<void> {
  const wasm = await loadSlmWasm();
  const messages: TrainerWorkerResponse[] = [];
  const handler = createTrainerWorkerHandler((msg) => messages.push(msg));

  const corpusTexts = [
    "model PidController\n  parameter Real Kp = 12.0;\n  Real e;\nequation\n  e = 0.0;\nend PidController;",
    "model FirstOrder\n  Real y(start = 0.0);\nequation\n  der(y) = -y + 1.0;\nend FirstOrder;",
  ];

  const qaExamples = [
    {
      id: "qa-1",
      question: "Write a balanced Modelica integrator.",
      answer: "model Int\n  Real x(start = 0.0);\nequation\n  der(x) = 1.0;\nend Int;",
      dialect: "modelica",
      compilerVerified: true,
      upvotes: 5,
    },
    {
      id: "qa-2-unverified",
      question: "Broken unverified model",
      answer: "model Broken\n  Real x;\nend Broken;",
      dialect: "modelica",
      compilerVerified: false,
      upvotes: 0,
    },
  ];

  // 1. Standalone run_pretrain
  await handler({
    id: "pre-1",
    type: "run_pretrain",
    recipe: TEST_RECIPE,
    samplePrompt: "model ",
    maxGenTokens: 10,
    input: { corpusTexts, qaExamples: [], rlvrPrompts: [], wasm },
  });
  const preDone = messages.find((m) => m.id === "pre-1" && m.type === "done");
  assert.ok(preDone && preDone.result && "stage" in preDone.result);
  const preRes = preDone.result as TrainerWorkerStageResult;
  assert.equal(preRes.stage, "pretrain");
  assert.equal(preRes.metrics?.steps, 3);
  assert.equal(typeof preRes.sampleOutput, "string");

  // 2. Standalone run_sft (should preserve active trainer and report compiler-verified filtering)
  await handler({
    id: "sft-1",
    type: "run_sft",
    recipe: TEST_RECIPE,
    samplePrompt: "[modelica] Write a balanced Modelica integrator.\n",
    maxGenTokens: 10,
    input: { corpusTexts: [], qaExamples, rlvrPrompts: [], wasm },
  });
  const sftDone = messages.find((m) => m.id === "sft-1" && m.type === "done");
  assert.ok(sftDone && sftDone.result && "stage" in sftDone.result);
  const sftRes = sftDone.result as TrainerWorkerStageResult;
  assert.equal(sftRes.stage, "sft");
  assert.equal(sftRes.keptCount, 1);
  assert.equal(sftRes.filteredOutCount, 1);

  // 3. Standalone run_rlvr
  await handler({
    id: "rlvr-1",
    type: "run_rlvr",
    recipe: TEST_RECIPE,
    maxGenTokens: 10,
    input: {
      corpusTexts: [],
      qaExamples: [],
      rlvrPrompts: [{ envId: "modelscript/modelica-pid-control@1.0.0", seed: 42, prompt: "model Pid\n" }],
      verifierOptions: { dialect: "modelica" },
      wasm,
    },
  });
  const rlvrDone = messages.find((m) => m.id === "rlvr-1" && m.type === "done");
  assert.ok(rlvrDone && rlvrDone.result && "stage" in rlvrDone.result);
  const rlvrRes = rlvrDone.result as TrainerWorkerStageResult;
  assert.equal(rlvrRes.stage, "rlvr");
  assert.equal(rlvrRes.metrics?.steps, 2);
  assert.ok(typeof rlvrRes.metrics?.meanReward === "number");

  // 4. Interactive sample
  await handler({
    id: "sample-1",
    type: "sample",
    samplePrompt: "model Test\n",
    maxGenTokens: 8,
  });
  const sampleDone = messages.find((m) => m.id === "sample-1" && m.type === "done");
  assert.ok(sampleDone && sampleDone.result && "stage" in sampleDone.result);
  const sampleRes = sampleDone.result as TrainerWorkerStageResult;
  assert.equal(sampleRes.stage, "sample");
  assert.equal(typeof sampleRes.completion, "string");

  // 5. Export GGUF after standalone stages
  await handler({ id: "exp-1", type: "export", quantOverride: "q4_0" });
  const expDone = messages.find((m) => m.id === "exp-1" && m.type === "done");
  assert.ok(expDone && expDone.result && "ggufBytes" in expDone.result);
  const expRes = expDone.result as SlmExportArtifacts;
  assert.equal(expRes.validation.valid, true);
  assert.ok(expRes.ggufBytes.byteLength > 0);

  // 6. Cancel resets cleanly
  await handler({ id: "cancel-1", type: "cancel" });
  const cancelDone = messages.find((m) => m.id === "cancel-1" && m.type === "done");
  assert.ok(cancelDone && cancelDone.result && "cancelled" in cancelDone.result && cancelDone.result.cancelled);

  console.log("[PASS] createTrainerWorkerHandler standalone run_pretrain / run_sft / run_rlvr / sample / export");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
