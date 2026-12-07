// SPDX-License-Identifier: AGPL-3.0-or-later

import { type SlmTrainingRecipeV1 } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  ALL_SLM_WGSL_SHADERS,
  createModelScriptRlvrVerifier,
  createQloraAdaptersFromGguf,
  createTrainerWorkerHandler,
  createWllamaOrWasmChatEngine,
  deleteCheckpoint,
  exportNanoSlmToGguf,
  generateOllamaModelfile,
  loadCheckpoint,
  loadSlmWasm,
  mergeQloraIntoBaseTensor,
  parseGgufBinary,
  readGgufTensorF32,
  saveCheckpoint,
  validateGgufBinary,
  WebGpuComputeExecutor,
  WebGpuSlmTrainer,
  type FullPipelineResult,
  type QaTrainingExample,
  type RlvrPromptCase,
  type RlvrVerifierFn,
  type SlmCheckpointPayload,
  type SlmExportArtifacts,
  type SlmTrainerProgress,
  type SlmWasmHandle,
  type TrainerWorkerResponse,
  type WebGpuDeviceLike,
} from "../src/index.js";
import { validateWgslShaderSource } from "../src/ml/webgpu-zonotope-wgsl.js";

function testWgslShaders(): void {
  const expectedKeys = [
    "GEMM_F32_WGSL",
    "GEMM_Q4_LORA_WGSL",
    "RMSNORM_FWD_WGSL",
    "ROPE_FWD_WGSL",
    "CAUSAL_GQA_ATTN_WGSL",
    "SWIGLU_FWD_WGSL",
    "MASKED_XENT_LOSS_WGSL",
    "MASKED_GRPO_DAPO_LOGITS_LOSS_WGSL",
    "GRPO_LOSS_WGSL",
    "ADAMW_STEP_WGSL",
    "GEMM_BWD_X_WGSL",
    "GEMM_BWD_W_WGSL",
    "RMSNORM_BWD_WGSL",
    "ROPE_BWD_WGSL",
    "CAUSAL_GQA_ATTN_BWD_WGSL",
    "SWIGLU_BWD_WGSL",
    "KV_CACHE_ATTN_DECODE_WGSL",
    "LOGITS_SAMPLE_LOGPROB_WGSL",
  ];

  assert.equal(Object.keys(ALL_SLM_WGSL_SHADERS).length, 18, "Expected 18 registered WGSL shaders");

  for (const key of expectedKeys) {
    const src = ALL_SLM_WGSL_SHADERS[key];
    assert.ok(typeof src === "string" && src.length > 0, `Missing WGSL shader '${key}'`);
    const res = validateWgslShaderSource(src);
    assert.equal(res.valid, true, `WGSL validation failed for ${key}: ${res.errors.join("; ")}`);
    assert.ok(res.entryPoint, `Missing entry point in ${key}`);
    assert.ok(res.bindings.length >= 2, `Expected >=2 bindings in ${key}`);
  }
  console.log(`[PASS] WGSL 1.0 shader validation (${expectedKeys.length} compute kernels)`);
}

function testOllamaModelfile(): void {
  const mf = generateOllamaModelfile({
    modelName: "modelscript-nano-0.1b",
    ggufFilename: "modelscript-nano-q8_0.gguf",
    systemPrompt: "Verify Modelica equations.",
    temperature: 0.15,
    stopTokens: ["<|endoftext|>", "end "],
  });
  assert.match(mf, /^FROM \.\/modelscript-nano-q8_0\.gguf/m);
  assert.match(mf, /^PARAMETER temperature 0\.15/m);
  assert.match(mf, /^PARAMETER stop "<\|endoftext\|>"/m);
  assert.match(mf, /^PARAMETER stop "end "/m);
  assert.match(mf, /Verify Modelica equations\./);
  console.log("[PASS] Ollama Modelfile generation");
}

async function testWasmAndPipeline(): Promise<void> {
  const coreWasmUrl = new URL("../../dsl/dist/modelscript-core.wasm", import.meta.url);
  const fallbackWasmUrl = new URL("../build/release.wasm", import.meta.url);
  const wasmUrl = fs.existsSync(fileURLToPath(coreWasmUrl)) ? coreWasmUrl : fallbackWasmUrl;
  const wasmPath = fileURLToPath(wasmUrl);
  if (!fs.existsSync(wasmPath)) {
    console.log(`[SKIP] WASM integration tests skipped (${wasmPath} not built yet).`);
    return;
  }

  const wasm = await loadSlmWasm(wasmUrl);
  assert.ok(wasm.arenaBase() > 0, "arenaBase should be initialized");

  // 1. Arena allocator
  const usedBefore = wasm.arenaUsed();
  const ptrA = wasm.arenaAlloc(128, 16);
  const ptrB = wasm.arenaAlloc(256, 32);
  assert.ok(ptrA > 0 && ptrB > ptrA);
  assert.equal(ptrB % 32, 0, "arenaAlloc must honor alignment");
  assert.ok(wasm.arenaUsed() >= usedBefore + 384);

  // 2. Deterministic PRNG
  wasm.seedRng(1, 2, 3, 4);
  const r1 = wasm.nextRngF32();
  const r2 = wasm.nextRngF32();
  wasm.seedRng(1, 2, 3, 4);
  assert.equal(wasm.nextRngF32(), r1);
  assert.equal(wasm.nextRngF32(), r2);
  assert.ok(r1 >= 0 && r1 < 1);

  // 3. BPE train / encode / decode / vocab
  wasm.bpeInit(512);
  const corpus =
    "model ThermalRC parameter Real R = 100.0; parameter Real C = 0.01; equation R * C * der(v) + v = 0; end ThermalRC;\n".repeat(
      8,
    );
  const vocabSize = wasm.trainBpe(corpus, 320);
  assert.ok(vocabSize >= 256, `Expected vocab >= 256, got ${vocabSize}`);
  const sampleText = "parameter Real R = 100.0;";
  const encoded = wasm.encodeBpe(sampleText);
  assert.ok(encoded.length > 0);
  const decoded = wasm.decodeBpe(encoded);
  assert.equal(decoded, sampleText);
  const vocabTokens = wasm.getVocabTokens();
  assert.equal(vocabTokens.length, wasm.getVocabSize());

  // 4. NTP & SFT packing
  const corpusEncoded = wasm.encodeBpe(corpus);
  const ntp = wasm.packNtp([corpusEncoded, corpusEncoded], 16, 1, 2);
  assert.ok(ntp.seqCount >= 1);
  assert.equal(ntp.sequences.length, ntp.seqCount * 16);

  const promptToks = wasm.encodeBpe("Question: RC time constant?");
  const ansToks = wasm.encodeBpe("tau = R * C");
  const sft = wasm.packSft(promptToks, ansToks, 48, 0, 2);
  assert.equal(sft.tokens.length, 48);
  assert.equal(sft.lossMask.length, 48);
  for (let i = 0; i < promptToks.length; i++) {
    assert.equal(sft.lossMask[i], 0, `Prompt token ${i} must have lossMask=0`);
  }
  const ansMaskOnes = sft.lossMask.reduce((acc, v) => acc + v, 0);
  assert.ok(ansMaskOnes >= 1, "Answer tokens must have non-zero lossMask");

  // 5. Activation buffer planner reuse
  const plan = wasm.planActivationBuffers([0, 0, 1, 2, 3], [2, 1, 3, 4, 4], [1024, 1024, 1024, 1024, 1024], 256);
  assert.equal(plan.offsets.length, 5);
  assert.ok(plan.peakBytes > 0 && plan.peakBytes < 5120, `Expected reuse (<5120), got ${plan.peakBytes}`);

  // 6. Logit sampling
  const logits = new Float32Array(vocabSize).fill(-5.0);
  logits[42] = 12.0;
  const sampled = wasm.sampleLogits(logits, { temperature: 0.1, topK: 5, topP: 0.9, minP: 0.05 });
  assert.equal(sampled, 42);

  // 7. GRPO advantages & clipped surrogate loss
  const adv = wasm.grpoAdvantages([0.0, 0.5, 1.0, 0.5]);
  assert.equal(adv.length, 4);
  const advMean = (adv[0]! + adv[1]! + adv[2]! + adv[3]!) / 4;
  assert.ok(Math.abs(advMean) < 1e-4, `GRPO advantages should be zero-mean, got ${advMean}`);
  assert.ok(adv[2]! > adv[0]!, "Higher reward must have higher advantage");

  const grpo = wasm.grpoLoss([-1.0, -1.2], [-1.1, -1.1], [-1.05, -1.05], [1.0, -1.0], 0.2, 0.04);
  assert.ok(Number.isFinite(grpo.loss));
  assert.equal(grpo.gradLogp.length, 2);

  // 8. Quantization & LoRA merge
  const hBits = wasm.f32ToF16Bits(1.5);
  assert.ok(Math.abs(wasm.f16BitsToF32(hBits) - 1.5) < 1e-3);

  const weights = new Float32Array(64);
  for (let i = 0; i < 64; i++) weights[i] = (i - 32) * 0.05;

  const q16 = wasm.quantizeF16(weights);
  const dq16 = wasm.dequantizeF16(q16);
  assert.ok(Math.abs(dq16[10]! - weights[10]!) < 1e-2);

  const q8 = wasm.quantizeQ8_0(weights);
  const dq8 = wasm.dequantizeQ8_0(q8, 64);
  assert.ok(Math.abs(dq8[10]! - weights[10]!) < 0.05);

  const q4 = wasm.quantizeQ4_0(weights);
  const dq4 = wasm.dequantizeQ4_0(q4, 64);
  assert.ok(Math.abs(dq4[10]! - weights[10]!) < 0.25);

  const baseW = new Float32Array([1, 2, 3, 4]);
  const loraA = new Float32Array([1, 0]);
  const loraB = new Float32Array([0.5, -0.5]);
  const merged = wasm.loraMergeF32(baseW, loraA, loraB, 2, 2, 1, 2.0);
  assert.ok(Math.abs(merged[0]! - 2.0) < 1e-5);
  assert.ok(Math.abs(merged[2]! - 2.0) < 1e-5);

  // 9. GGUF export & header validation across quant formats
  const cfg = { vocabSize: 320, dim: 32, nLayers: 1, nHeads: 2, nKvHeads: 2, ffnDim: 64, seqLen: 32 };
  for (const quantFormat of ["f16", "q8_0", "q4_0"] as const) {
    const gguf = exportNanoSlmToGguf(wasm, {
      modelName: "nano-test",
      config: cfg,
      vocabTokens,
      quantFormat,
    });
    const val = validateGgufBinary(wasm, gguf);
    assert.equal(val.valid, true, `GGUF (${quantFormat}) must validate`);
    assert.equal(val.version, 3);
    assert.ok(val.tensorCount >= 10);
  }

  // 10. Full WebGpuSlmTrainer pipeline + wllama/WASM chat adapter
  const recipe: SlmTrainingRecipeV1 = {
    schema: "modelscript.slm-recipe.v1",
    id: "test-nano-recipe",
    name: "modelscript-nano-test",
    target: "browser-webgpu",
    model: {
      mode: "nano-scratch",
      arch: "llama",
      ...cfg,
    },
    pretrain: {
      datasetRefs: ["@modelscript/msl-corpus@0.1.0"],
      steps: 3,
      microBatchSize: 1,
      gradAccumSteps: 1,
      lr: 1e-3,
    },
    sft: {
      qaPackRefs: ["@modelscript/qa-verified@0.1.0"],
      requireCompilerVerified: true,
      minUpvotes: 1,
      epochs: 3,
      lr: 5e-4,
    },
    rlvr: {
      algorithm: "grpo",
      envRefs: [{ envId: "modelica-rc", version: "1.0.0", seedRange: [1, 100] }],
      groupSize: 2,
      maxCompletionTokens: 6,
      klBeta: 0.04,
      steps: 2,
      lr: 1e-4,
    },
    export: {
      format: "gguf-q8_0",
      generateOllamaModelfile: true,
      registerInEditorChat: true,
    },
  };

  const trainer = await WebGpuSlmTrainer.create(recipe, wasm);
  const progressEvents: SlmTrainerProgress[] = [];

  const qaExamples: QaTrainingExample[] = [
    {
      id: "qa-1",
      question: "Define RC equation",
      answer: "R * C * der(v) + v = 0;",
      dialect: "modelica",
      compilerVerified: true,
      upvotes: 5,
    },
    {
      id: "qa-unverified",
      question: "Bad example",
      answer: "broken syntax",
      dialect: "modelica",
      compilerVerified: false,
      upvotes: 10,
    },
  ];

  const rlvrPrompts: RlvrPromptCase[] = [{ envId: "modelica-rc", seed: 42, prompt: "model RC\n" }];
  const verifier: RlvrVerifierFn = async (_prompt, completion) => ({
    reward: completion.length > 0 ? 1.0 : 0.0,
    passedGates: completion.length > 0 ? 1 : 0,
    diagnostics: [],
  });

  const result = await trainer.runFullPipeline({
    corpusTexts: [corpus],
    qaExamples,
    rlvrPrompts,
    verifier,
    onProgress: (ev) => progressEvents.push(ev),
  });

  assert.ok(["webgpu", "wasm-simd"].includes(result.backend));
  assert.ok(result.vramPlannedBytes > 0);
  assert.equal(result.pretrain.steps, 3);
  assert.equal(result.sft.steps, 3);
  assert.equal(result.rlvr.steps, 2);
  assert.equal(result.artifacts.validation.valid, true);
  assert.ok(progressEvents.some((e) => e.stage === "pretrain"));
  assert.ok(progressEvents.some((e) => e.stage === "sft"));
  assert.ok(progressEvents.some((e) => e.stage === "rlvr"));
  assert.ok(progressEvents.some((e) => e.stage === "export"));

  const chatEngine = await createWllamaOrWasmChatEngine({
    ggufBytes: result.artifacts.ggufBytes,
    wasm,
    modelName: "modelscript-nano-test",
    vocabSize: cfg.vocabSize,
    seqLen: cfg.seqLen,
  });
  const reply = await chatEngine.chat.completions.create({
    messages: [{ role: "user", content: "parameter Real R" }],
    max_tokens: 6,
    temperature: 0.2,
  });
  assert.ok((reply.choices?.length ?? 0) >= 1);
  trainer.dispose();
  console.log("[PASS] Full WASM + WebGpuSlmTrainer + GGUF + Chat Engine integration");

  await testWebGpuExecutor(wasm);
  await testGgufParseDequantAndQlora(wasm, vocabTokens);
  await testOpfsCheckpointRoundTrip();
  await testRlvrVerifierBridge(wasm, recipe);
  await testTrainerWorkerHandler(wasm, recipe, corpus, qaExamples, rlvrPrompts);
}

async function testWebGpuExecutor(wasm: SlmWasmHandle): Promise<void> {
  let resolveLost!: (info: unknown) => void;
  const lostPromise = new Promise<unknown>((resolve) => {
    resolveLost = resolve;
  });

  const submittedBatches: unknown[][] = [];
  const createdBuffers: { label?: string | undefined; size: number; destroyed: boolean }[] = [];
  let nowMs = 0;

  const mockDevice: WebGpuDeviceLike = {
    lost: lostPromise,
    queue: {
      writeBuffer: () => {},
      submit: (cmdBufs) => {
        submittedBatches.push(cmdBufs);
      },
    },
    createShaderModule: ({ label }) => ({ label }),
    createBuffer: ({ label, size }) => {
      const rec = { label, size, destroyed: false };
      createdBuffers.push(rec);
      return {
        size,
        destroy: () => {
          rec.destroyed = true;
        },
      };
    },
    createComputePipelineAsync: async () => ({
      getBindGroupLayout: () => ({}),
    }),
    createBindGroup: ({ label }) => ({ label }),
    createCommandEncoder: () => ({
      beginComputePass: () => ({
        setPipeline: () => {},
        setBindGroup: () => {},
        dispatchWorkgroups: () => {},
        end: () => {},
      }),
      finish: () => ({ ok: true }),
    }),
  };

  const executor = await WebGpuComputeExecutor.create(mockDevice, wasm, {
    maxChunkMs: 40,
    clock: () => nowMs,
  });

  const stats0 = executor.getStats();
  assert.equal(stats0.compiledPipelines, 18, "All 18 WGSL shaders should compile into pipelines");
  assert.ok(stats0.activationBufferBytes > 0, "Unified activation buffer must be planned via WASM");
  assert.equal(stats0.deviceLost, false);

  const bufA = executor.createStorageBuffer("matA", new Float32Array(16));
  const bufB = executor.createStorageBuffer("matB", new Float32Array(16));
  const bufC = executor.createStorageBuffer("matC", new Float32Array(16));
  const bufX = executor.createStorageBuffer("xIn", new Float32Array(16));
  const bufG = executor.createStorageBuffer("gamma", new Float32Array(4).fill(1));
  const bufY = executor.createStorageBuffer("yOut", new Float32Array(16));
  const bufW = executor.createStorageBuffer("w", new Float32Array(16));
  const bufGrad = executor.createStorageBuffer("grad", new Float32Array(16));
  const bufM1 = executor.createStorageBuffer("m1", new Float32Array(16));
  const bufM2 = executor.createStorageBuffer("m2", new Float32Array(16));

  await executor.runChunkedBatch(async () => {
    assert.equal(await executor.dispatchMatmulF32({ m: 4, n: 4, k: 4, matA: bufA, matB: bufB, matC: bufC }), true);
    nowMs += 45; // Trigger 40ms chunk split
    assert.equal(await executor.dispatchRmsNorm({ rows: 4, dim: 4, xIn: bufX, gamma: bufG, yOut: bufY }), true);
    nowMs += 5;
    assert.equal(
      await executor.dispatchAdamW({
        count: 16,
        lr: 1e-3,
        step: 1,
        weights: bufW,
        grads: bufGrad,
        moment1: bufM1,
        moment2: bufM2,
      }),
      true,
    );
  });

  const stats1 = executor.getStats();
  assert.equal(stats1.dispatchCount, 3);
  assert.equal(stats1.chunkSubmitCount, 2, "45ms gap should split dispatches into 2 chunked submissions");
  assert.equal(submittedBatches.length, 2);

  // Trigger deviceLost and verify graceful handling
  resolveLost({ reason: "destroyed", message: "simulated GPU loss" });
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(executor.isDeviceLost(), true);
  assert.equal(await executor.dispatchMatmulF32({ m: 4, n: 4, k: 4, matA: bufA, matB: bufB, matC: bufC }), false);
  assert.equal(executor.getStats().deviceLost, true);

  executor.dispose();
  assert.ok(createdBuffers.some((b) => b.destroyed));
  console.log("[PASS] WebGpuComputeExecutor pipelines, unified activation buffer, chunking & deviceLost");
}

async function testGgufParseDequantAndQlora(wasm: SlmWasmHandle, vocabTokens: string[]): Promise<void> {
  const cfg = {
    vocabSize: vocabTokens.length,
    dim: 32,
    nLayers: 1,
    nHeads: 2,
    nKvHeads: 2,
    ffnDim: 64,
    seqLen: 32,
    ropeFreqBase: 50000.0,
    rmsNormEps: 1e-6,
  };

  const makeMat = (rows: number, cols: number, scale: number): Float32Array => {
    const out = new Float32Array(rows * cols);
    for (let i = 0; i < out.length; i++) {
      out[i] = Math.sin(i * 0.37) * scale;
    }
    return out;
  };

  const qWeightOrig = makeMat(32, 32, 0.5);
  const ffnGateOrig = makeMat(64, 32, 0.4);
  const normOrig = new Float32Array(32).fill(1.25);

  const inputTensors = [
    { name: "blk.0.attn_norm.weight", dims: [32], data: normOrig },
    { name: "blk.0.attn_q.weight", dims: [32, 32], data: qWeightOrig },
    { name: "blk.0.ffn_gate.weight", dims: [32, 64], data: ffnGateOrig },
  ];

  for (const quantFormat of ["f16", "q8_0", "q4_0"] as const) {
    const gguf = exportNanoSlmToGguf(wasm, {
      modelName: "qlora-roundtrip-test",
      config: cfg,
      vocabTokens,
      quantFormat,
      tensors: inputTensors,
      merges: ["pa ra", "me ter"],
    });

    const parsed = parseGgufBinary(wasm, gguf);
    assert.equal(parsed.version, 3);
    assert.equal(parsed.tensorCount, 3);
    assert.equal(parsed.kvCount, 17);
    assert.equal(parsed.metadata["llama.rope.freq_base"], 50000.0);
    assert.ok(Math.abs(Number(parsed.metadata["llama.attention.layer_norm_rms_epsilon"]) - 1e-6) < 1e-10);
    assert.equal(parsed.metadata["tokenizer.ggml.bos_token_id"], 1);
    assert.equal(parsed.metadata["tokenizer.ggml.eos_token_id"], 2);
    assert.deepEqual(parsed.metadata["tokenizer.ggml.merges"], ["pa ra", "me ter"]);

    const qInfo = parsed.tensorMap.get("blk.0.attn_q.weight");
    assert.ok(qInfo, "Parsed GGUF must contain blk.0.attn_q.weight");
    const dqQ = readGgufTensorF32(wasm, gguf, qInfo);
    assert.equal(dqQ.length, qWeightOrig.length);

    const tol = quantFormat === "f16" ? 1e-2 : quantFormat === "q8_0" ? 0.03 : 0.15;
    for (let i = 0; i < dqQ.length; i++) {
      assert.ok(
        Math.abs(dqQ[i]! - qWeightOrig[i]!) < tol,
        `GGUF ${quantFormat} mismatch at ${i}: got ${dqQ[i]}, expected ${qWeightOrig[i]}`,
      );
    }

    if (quantFormat === "q8_0") {
      const adapters = createQloraAdaptersFromGguf(parsed, {
        rank: 2,
        alpha: 4.0,
        targetModules: ["attn_q", "ffn_gate"],
      });
      assert.equal(adapters.length, 2);

      const qAdapter = adapters.find((a) => a.name === "blk.0.attn_q.weight");
      assert.ok(qAdapter);
      assert.equal(qAdapter.outDim, 32);
      assert.equal(qAdapter.inDim, 32);
      assert.equal(qAdapter.loraA.length, 2 * 32);
      assert.equal(qAdapter.loraB.length, 32 * 2);

      // Populate non-zero loraB and check exact WASM merge parity
      for (let i = 0; i < qAdapter.loraB.length; i++) {
        qAdapter.loraB[i] = ((i % 5) - 2) * 0.1;
      }
      const merged = mergeQloraIntoBaseTensor(wasm, dqQ, qAdapter);
      const scale = qAdapter.alpha / qAdapter.rank;
      for (let r = 0; r < qAdapter.outDim; r++) {
        for (let c = 0; c < qAdapter.inDim; c++) {
          let delta = 0;
          for (let k = 0; k < qAdapter.rank; k++) {
            delta += qAdapter.loraB[r * qAdapter.rank + k]! * qAdapter.loraA[k * qAdapter.inDim + c]!;
          }
          const expected = dqQ[r * qAdapter.inDim + c]! + scale * delta;
          assert.ok(
            Math.abs(merged[r * qAdapter.inDim + c]! - expected) < 1e-4,
            `QLoRA merge parity mismatch at (${r},${c})`,
          );
        }
      }
    }
  }

  // Also verify F32 (ggmlType = 0) tensor reading via readGgufTensorF32
  const f32Vals = new Float32Array([1.5, -2.25, 0.0, 4.75]);
  const f32Bytes = new Uint8Array(32 + f32Vals.byteLength);
  new DataView(f32Bytes.buffer).setFloat32(32, 1.5, true);
  new DataView(f32Bytes.buffer).setFloat32(36, -2.25, true);
  new DataView(f32Bytes.buffer).setFloat32(40, 0.0, true);
  new DataView(f32Bytes.buffer).setFloat32(44, 4.75, true);
  const f32Read = readGgufTensorF32(wasm, f32Bytes, {
    name: "test.f32",
    nDims: 1,
    dims: [4],
    ggmlType: 0,
    offset: 0,
    elemCount: 4,
    byteLength: 16,
    dataSectionOffset: 32,
  });
  assert.deepEqual(Array.from(f32Read), [1.5, -2.25, 0.0, 4.75]);

  console.log("[PASS] GGUF v3 parse + f32/f16/q8_0/q4_0 dequantize + QLoRA merge parity");
}

async function testOpfsCheckpointRoundTrip(): Promise<void> {
  const key = "slm-test/ckpt-step-3";
  const payload: SlmCheckpointPayload = {
    version: 1,
    recipeId: "test-nano-recipe",
    stage: "sft",
    step: 3,
    savedAtIso: "2026-11-29T00:00:00.000Z",
    loss: 1.42,
    weightsF32: new Float32Array([0.25, -0.5, 1.75]),
    vocabTokens: ["<pad>", "<bos>", "<eos>"],
    metadata: { lr: 5e-4 },
  };

  await saveCheckpoint(key, payload);
  const loaded = await loadCheckpoint(key);
  assert.ok(loaded !== null, "Checkpoint should load back");
  assert.equal(loaded.recipeId, payload.recipeId);
  assert.equal(loaded.stage, "sft");
  assert.equal(loaded.step, 3);
  assert.equal(loaded.loss, 1.42);
  assert.ok(loaded.weightsF32 instanceof Float32Array, "Float32Array weights should round-trip as Float32Array");
  assert.deepEqual(Array.from(loaded.weightsF32), [0.25, -0.5, 1.75]);
  assert.deepEqual(loaded.vocabTokens, ["<pad>", "<bos>", "<eos>"]);

  await deleteCheckpoint(key);
  const afterDelete = await loadCheckpoint(key);
  assert.equal(afterDelete, null, "Deleted checkpoint must return null");
  console.log("[PASS] OPFS / in-memory checkpoint round-trip");
}

async function testRlvrVerifierBridge(wasm: SlmWasmHandle, recipe: SlmTrainingRecipeV1): Promise<void> {
  const verifier = createModelScriptRlvrVerifier({
    dialect: "modelica",
    requiredSymbols: ["R", "C", "v"],
    timeoutMs: 1500,
    fuelBudget: 25_000,
  });

  const goodVerdict = await verifier(
    "Write RC circuit",
    "model ThermalRC parameter Real R = 100.0; parameter Real C = 0.01; Real v; equation R * C * der(v) + v = 0; end ThermalRC;",
    { envId: "modelica-rc", version: "1.0.0", seed: 7 },
  );
  assert.equal(goodVerdict.passedGates, 4);
  assert.equal(goodVerdict.reward, 1.0);
  assert.equal(goodVerdict.diagnostics.length, 0);

  const hackedVerdict = await verifier("Write RC circuit", "model ThermalRC end ThermalRC;", {
    envId: "modelica-rc",
    version: "1.0.0",
    seed: 8,
  });
  assert.equal(hackedVerdict.passedGates, 0);
  assert.equal(hackedVerdict.reward, 0);
  assert.ok(hackedVerdict.diagnostics.length > 0);

  const brokenVerdict = await verifier(
    "Write RC circuit",
    "model ThermalRC parameter Real R = (100.0; equation der(v = 0; end ThermalRC;",
    { envId: "modelica-rc", version: "1.0.0", seed: 9 },
  );
  assert.ok(brokenVerdict.passedGates < 4);
  assert.ok(brokenVerdict.reward < 1.0);

  const trainer = await WebGpuSlmTrainer.create(recipe, wasm);
  const rlvrMetrics = await trainer.runRlvrStage(
    [{ envId: "modelica-rc", seed: 42, prompt: "model ThermalRC\n" }],
    verifier,
  );
  assert.equal(rlvrMetrics.steps, recipe.rlvr?.steps);
  assert.ok(Number.isFinite(rlvrMetrics.meanLoss));
  trainer.dispose();
  console.log("[PASS] Real ModelScript RLVR verifier bridge inside WebGpuSlmTrainer.runRlvrStage()");
}

async function testTrainerWorkerHandler(
  wasm: SlmWasmHandle,
  recipe: SlmTrainingRecipeV1,
  corpus: string,
  qaExamples: readonly QaTrainingExample[],
  rlvrPrompts: readonly RlvrPromptCase[],
): Promise<void> {
  const messages: TrainerWorkerResponse[] = [];
  const handler = createTrainerWorkerHandler((msg) => messages.push(msg));

  await handler({
    id: "job-1",
    type: "start",
    recipe,
    input: {
      corpusTexts: [corpus],
      qaExamples,
      rlvrPrompts,
      verifierOptions: { dialect: "modelica" },
      wasm,
    },
  });

  assert.ok(messages.some((m) => m.id === "job-1" && m.type === "progress"));
  const doneMsg = messages.find((m) => m.id === "job-1" && m.type === "done");
  assert.ok(doneMsg && doneMsg.result && "artifacts" in doneMsg.result);
  const fullRes = doneMsg.result as FullPipelineResult;
  assert.equal(fullRes.artifacts.validation.valid, true);

  await handler({ id: "job-2", type: "export", quantOverride: "f16" });
  const exportDone = messages.find((m) => m.id === "job-2" && m.type === "done");
  assert.ok(exportDone && exportDone.result && "ggufBytes" in exportDone.result);
  const exportRes = exportDone.result as SlmExportArtifacts;
  assert.equal(exportRes.validation.valid, true);

  await handler({ id: "job-3", type: "cancel" });
  const cancelDone = messages.find((m) => m.id === "job-3" && m.type === "done");
  assert.ok(cancelDone && cancelDone.result && "cancelled" in cancelDone.result && cancelDone.result.cancelled);
  console.log("[PASS] createTrainerWorkerHandler() start / export / cancel protocol");
}

async function main(): Promise<void> {
  testWgslShaders();
  testOllamaModelfile();
  await testWasmAndPipeline();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
