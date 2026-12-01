// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SlmTrainingRecipeV1 } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { DataParallelCpuTrainer, loadSlmWasm } from "../src/index.js";

const DP_TEST_RECIPE: SlmTrainingRecipeV1 = {
  schema: "modelscript.slm-recipe.v1",
  id: "dp-simd-parity-test",
  name: "dp-simd-parity",
  target: "browser-webgpu",
  model: {
    mode: "nano-scratch",
    arch: "llama",
    vocabSize: 320,
    dim: 32,
    nLayers: 1,
    nHeads: 4,
    nKvHeads: 2,
    ffnDim: 64,
    seqLen: 24,
  },
  pretrain: {
    datasetRefs: ["@modelscript/tiny-engineering-chat-nano@0.1.0"],
    steps: 4,
    microBatchSize: 1,
    gradAccumSteps: 1,
    lr: 0.002,
    warmupSteps: 1,
    weightDecay: 0.01,
  },
  export: {
    format: "gguf-q4_0",
    generateOllamaModelfile: true,
    registerInEditorChat: true,
  },
};

function alignUp(v: number, a: number): number {
  return (v + a - 1) & ~(a - 1);
}

async function main(): Promise<void> {
  const corpus = [
    "<|user|> Fix M3001 in Servo.mo\n<|assistant|> Replace phi with w in J * der(w) + d * w = tau.<|end|>",
    "<|user|> Write a balanced Modelica PID controller.\n<|assistant|> model Pid\n  Real e, ie(start=0);\nequation\n  e = 1.0;\n  der(ie) = e;\nend Pid;<|end|>",
    "<|user|> Write an RC low-pass filter.\n<|assistant|> model RC\n  Real v(start=0);\nequation\n  0.01 * der(v) + v = 5.0;\nend RC;<|end|>",
    "<|user|> Hello\n<|assistant|> Hello! I am your local ModelScript engineering assistant.<|end|>",
  ];

  // 1. Compare 4-replica DataParallelCpuTrainer (1 step, microBatchSize=1 => 4 sequences)
  // against single-instance 4-microbatch accumulated gradient + AdamW update
  const dpTrainer = await DataParallelCpuTrainer.create(DP_TEST_RECIPE, { workerCount: 4, seed: 1337 });
  const initialWeights = dpTrainer.getWeights();

  const refWasm = await loadSlmWasm();
  refWasm.seedRng(1337, (1337 ^ 0x9e3779b9) >>> 0, (1337 ^ 0x85ebca6b) >>> 0, (1337 ^ 0xc2b2ae35) >>> 0);
  refWasm.bpeInit(DP_TEST_RECIPE.model.mode === "nano-scratch" ? DP_TEST_RECIPE.model.vocabSize : 320);
  refWasm.exports.nano_init(320, 32, 1, 4, 64, 24);
  refWasm.trainBpe(corpus.join("\n"), 320);
  refWasm.loadWeightsIn(initialWeights);

  const docs = corpus.map((t) => refWasm.encodeBpe(t));
  const packed = refWasm.packNtp(docs, 24, 1, 2);
  assert.ok(packed.seqCount >= 1);

  refWasm.exports.nano_zero_grads();
  const stepLen = 23;
  const tokBytes = alignUp(stepLen * 4, 16);
  const base = refWasm.ensureScratch(tokBytes * 2);
  const inPtr = base;
  const tgtPtr = base + tokBytes;

  for (let r = 0; r < 4; r++) {
    const seqIdx = r % packed.seqCount;
    const buf = refWasm.memory.buffer;
    const inView = new Int32Array(buf, inPtr, stepLen);
    const tgtView = new Int32Array(buf, tgtPtr, stepLen);
    for (let t = 0; t < stepLen; t++) {
      inView[t] = packed.sequences[seqIdx * 24 + t]!;
      tgtView[t] = packed.sequences[seqIdx * 24 + t + 1]!;
    }
    refWasm.exports.nano_forward_loss(inPtr, tgtPtr, 0, stepLen);
    refWasm.exports.nano_backward_accumulate();
  }

  const refGrads = refWasm.getGradsView();
  for (let i = 0; i < refGrads.length; i++) {
    refGrads[i] = refGrads[i]! / 4;
  }
  refWasm.exports.nano_apply_adamw(0.002, 0.9, 0.999, 1e-8, 0.01);
  const refUpdatedWeights = refWasm.copyWeightsOut();

  const step1Res = await dpTrainer.runPretrain(corpus, {
    steps: 1,
    microBatchSize: 1,
    lr: 0.002,
    warmupSteps: 1,
    weightDecay: 0.01,
  });
  assert.equal(step1Res.workerCount, 4);
  assert.ok(Number.isFinite(step1Res.metrics.finalLoss) && step1Res.metrics.finalLoss > 0);

  const dpUpdatedWeights = dpTrainer.getWeights();
  let maxDiff = 0;
  for (let i = 0; i < dpUpdatedWeights.length; i++) {
    const d = Math.abs(dpUpdatedWeights[i]! - refUpdatedWeights[i]!);
    if (d > maxDiff) maxDiff = d;
  }
  assert.ok(maxDiff < 1e-5, `Expected DP weights to match single-instance accumulated AdamW (maxDiff=${maxDiff})`);

  // 2. Run multi-step cosine schedule and verify GGUF export
  const multiRes = await dpTrainer.runPretrain(corpus, {
    steps: 5,
    microBatchSize: 1,
    lr: 0.003,
    warmupSteps: 1,
  });
  assert.equal(multiRes.metrics.steps, 5);
  assert.ok(Number.isFinite(multiRes.metrics.finalLoss));

  const artifacts = dpTrainer.exportArtifacts("q4_0");
  assert.equal(artifacts.validation.valid, true);
  assert.ok(artifacts.ggufBytes.byteLength > 0);

  // 3. Verify BPE merge export/import parity on a fresh WASM instance
  const merges = refWasm.exportBpeMerges();
  assert.ok(merges.length > 0 && merges.length % 2 === 0, "Expected non-empty exported BPE merge pairs");
  const probeStr = "<|user|> Fix M3001 in Servo.mo\n<|assistant|> J * der(w) + d * w = tau.<|end|>";
  const refEncoded = refWasm.encodeBpe(probeStr);

  const restoredWasm = await loadSlmWasm();
  const restoredVocab = restoredWasm.loadBpeMerges(merges);
  assert.equal(restoredVocab, refWasm.getVocabSize());
  const restoredEncoded = restoredWasm.encodeBpe(probeStr);
  assert.deepEqual(Array.from(restoredEncoded), Array.from(refEncoded));
  assert.equal(restoredWasm.decodeBpe(restoredEncoded), probeStr);

  // 4. Verify pre-tokenized Uint16Array shard streaming + cooperative shouldStop + probes
  const flatToks = new Uint16Array(24 * 6);
  for (let s = 0; s < 6; s++) {
    for (let t = 0; t < 24; t++) {
      flatToks[s * 24 + t] = restoredEncoded[t % restoredEncoded.length]!;
    }
  }
  const dpShardTrainer = await DataParallelCpuTrainer.create(DP_TEST_RECIPE, { workerCount: 2, seed: 42 });
  assert.equal(dpShardTrainer.loadPretrainedBpeMerges(merges), restoredVocab);

  let stopNow = false;
  let probeSeen = false;
  const shardRes = await dpShardTrainer.runPretrainFromTokens(
    flatToks,
    {
      steps: 100,
      durationBudgetMs: 10000,
      microBatchSize: 1,
      lr: 0.004,
      warmupSteps: 1,
      probeIntervalSteps: 2,
      shouldStop: () => stopNow,
    },
    (ev) => {
      if (ev.sampleOutput !== undefined) {
        probeSeen = true;
      }
      if (ev.step >= 3) {
        stopNow = true;
      }
    },
  );
  assert.equal(shardRes.metrics.steps, 3, "Expected cooperative shouldStop after step 3");
  assert.equal(probeSeen, true, "Expected live probe callback at probeIntervalSteps=2");
  assert.ok(Number.isFinite(shardRes.metrics.finalLoss));
  dpShardTrainer.dispose();

  dpTrainer.dispose();
  console.log(
    `[PASS] WASM SIMD128 + 4-worker DP parity + BPE merge export/import + shard stream (maxDiff=${maxDiff.toExponential(2)})`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
