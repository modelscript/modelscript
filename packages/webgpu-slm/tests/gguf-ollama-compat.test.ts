// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SlmTrainingRecipeV1 } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  exportNanoSlmToGguf,
  generateOllamaModelfile,
  GGML_TYPE_F16,
  GGML_TYPE_F32,
  GGML_TYPE_Q4_0,
  GGML_TYPE_Q8_0,
  loadSlmWasm,
  parseGgufBinary,
  readGgufTensorF32,
  WebGpuSlmTrainer,
  type QaTrainingExample,
  type RlvrPromptCase,
  type RlvrVerifierFn,
  type SlmTrainerProgress,
  type SlmWasmHandle,
  type WebGpuDeviceLike,
} from "../src/index.js";

const GGUF_MAGIC = 0x46554747; // "GGUF" little-endian
const GGUF_ALIGNMENT = 32;

function createMockWebGpuDevice(): {
  device: WebGpuDeviceLike;
  triggerLost: (reason?: string) => void;
  stats: () => {
    shaderModules: number;
    pipelines: number;
    buffersCreated: number;
    buffersDestroyed: number;
    submits: number;
    deviceDestroyed: boolean;
  };
  setThrowOnEncode: (shouldThrow: boolean) => void;
} {
  let resolveLost!: (info: unknown) => void;
  const lost = new Promise<unknown>((resolve) => {
    resolveLost = resolve;
  });

  let shaderModules = 0;
  let pipelines = 0;
  let buffersCreated = 0;
  let buffersDestroyed = 0;
  let submits = 0;
  let deviceDestroyed = false;
  let throwOnEncode = false;

  const device: WebGpuDeviceLike = {
    lost,
    queue: {
      writeBuffer: () => {},
      submit: (cmdBufs) => {
        submits += cmdBufs.length > 0 ? 1 : 0;
      },
    },
    createShaderModule: ({ label }) => {
      shaderModules += 1;
      return { label };
    },
    createBuffer: ({ size }) => {
      buffersCreated += 1;
      let destroyed = false;
      return {
        size,
        destroy: () => {
          if (!destroyed) {
            destroyed = true;
            buffersDestroyed += 1;
          }
        },
      };
    },
    createComputePipelineAsync: async () => {
      pipelines += 1;
      return {
        getBindGroupLayout: () => ({}),
      };
    },
    createBindGroup: ({ label }) => ({ label }),
    createCommandEncoder: () => {
      if (throwOnEncode) {
        throw new Error("Device lost during createCommandEncoder");
      }
      return {
        beginComputePass: () => ({
          setPipeline: () => {},
          setBindGroup: () => {},
          dispatchWorkgroups: () => {},
          end: () => {},
        }),
        finish: () => ({ ok: true }),
      };
    },
    destroy: () => {
      deviceDestroyed = true;
    },
  };

  return {
    device,
    triggerLost: (reason = "destroyed") => {
      resolveLost({ reason, message: "simulated GPU device loss" });
    },
    stats: () => ({
      shaderModules,
      pipelines,
      buffersCreated,
      buffersDestroyed,
      submits,
      deviceDestroyed,
    }),
    setThrowOnEncode: (shouldThrow: boolean) => {
      throwOnEncode = shouldThrow;
    },
  };
}

function expectedCanonicalTensorNames(nLayers: number): string[] {
  const names: string[] = ["token_embd.weight"];
  for (let l = 0; l < nLayers; l++) {
    names.push(
      `blk.${l}.attn_norm.weight`,
      `blk.${l}.attn_q.weight`,
      `blk.${l}.attn_k.weight`,
      `blk.${l}.attn_v.weight`,
      `blk.${l}.attn_output.weight`,
      `blk.${l}.ffn_norm.weight`,
      `blk.${l}.ffn_gate.weight`,
      `blk.${l}.ffn_up.weight`,
      `blk.${l}.ffn_down.weight`,
    );
  }
  names.push("output_norm.weight", "output.weight");
  return names;
}

function testGgufOllamaSpecCompliance(wasm: SlmWasmHandle): void {
  const cfg = {
    vocabSize: 320,
    dim: 32,
    nLayers: 2,
    nHeads: 4,
    nKvHeads: 4,
    ffnDim: 64,
    seqLen: 32,
    ropeFreqBase: 10000.0,
    rmsNormEps: 1e-5,
  };

  wasm.seedRng(11, 22, 33, 44);
  wasm.bpeInit(cfg.vocabSize);
  const corpus =
    "model ThermalRC parameter Real R = 100.0; parameter Real C = 0.01; equation R * C * der(v) + v = 0; end ThermalRC;\n".repeat(
      6,
    );
  wasm.trainBpe(corpus, cfg.vocabSize);
  const rc = wasm.exports.nano_init(cfg.vocabSize, cfg.dim, cfg.nLayers, cfg.nHeads, cfg.ffnDim, cfg.seqLen);
  assert.ok(rc >= 0, `nano_init failed with ${rc}`);

  const vocabTokens = wasm.getVocabTokens();
  const merges = ["pa ra", "me ter"];
  const expectedNames = expectedCanonicalTensorNames(cfg.nLayers);

  for (const quantFormat of ["f16", "q8_0", "q4_0"] as const) {
    const ggufBytes = exportNanoSlmToGguf(wasm, {
      modelName: "modelscript-ollama-compat",
      config: cfg,
      vocabTokens,
      quantFormat,
      merges,
      bosTokenId: 1,
      eosTokenId: 2,
    });

    const dv = new DataView(ggufBytes.buffer, ggufBytes.byteOffset, ggufBytes.byteLength);
    assert.equal(dv.getUint32(0, true), GGUF_MAGIC, `Magic must be 0x46554747 ('GGUF') for ${quantFormat}`);
    assert.equal(dv.getUint32(4, true), 3, `GGUF version must be 3 for ${quantFormat}`);

    const parsed = parseGgufBinary(wasm, ggufBytes);
    assert.equal(parsed.version, 3);
    assert.equal(parsed.alignment, GGUF_ALIGNMENT);
    assert.equal(
      parsed.dataSectionOffset % GGUF_ALIGNMENT,
      0,
      `dataSectionOffset (${parsed.dataSectionOffset}) must be 32-byte aligned`,
    );

    // Required llama.cpp / Ollama KV keys
    assert.equal(parsed.metadata["general.architecture"], "llama");
    assert.equal(parsed.metadata["llama.context_length"], cfg.seqLen);
    assert.equal(parsed.metadata["llama.embedding_length"], cfg.dim);
    assert.equal(parsed.metadata["llama.block_count"], cfg.nLayers);
    assert.equal(parsed.metadata["llama.feed_forward_length"], cfg.ffnDim);
    assert.equal(parsed.metadata["llama.attention.head_count"], cfg.nHeads);
    assert.equal(parsed.metadata["llama.attention.head_count_kv"], cfg.nKvHeads);
    assert.ok(Math.abs(Number(parsed.metadata["llama.rope.freq_base"]) - 10000.0) < 1e-4);
    assert.ok(Math.abs(Number(parsed.metadata["llama.attention.layer_norm_rms_epsilon"]) - 1e-5) < 1e-9);
    assert.equal(parsed.metadata["tokenizer.ggml.model"], "gpt2");
    assert.ok(Array.isArray(parsed.metadata["tokenizer.ggml.tokens"]));
    assert.equal((parsed.metadata["tokenizer.ggml.tokens"] as unknown[]).length, cfg.vocabSize);
    assert.deepEqual(parsed.metadata["tokenizer.ggml.merges"], merges);
    assert.equal(parsed.metadata["tokenizer.ggml.bos_token_id"], 1);
    assert.equal(parsed.metadata["tokenizer.ggml.eos_token_id"], 2);

    // Canonical tensor names and exact alignment + byte sizes
    assert.equal(parsed.tensors.length, expectedNames.length);
    assert.deepEqual(
      parsed.tensors.map((t) => t.name),
      expectedNames,
      `Tensor names must match canonical llama.cpp ordering for ${quantFormat}`,
    );

    for (const t of parsed.tensors) {
      assert.equal(t.offset % GGUF_ALIGNMENT, 0, `Tensor '${t.name}' offset ${t.offset} must be 32-byte aligned`);
      assert.equal(
        (t.dataSectionOffset + t.offset) % GGUF_ALIGNMENT,
        0,
        `Tensor '${t.name}' absolute offset must be 32-byte aligned`,
      );
      assert.ok(
        t.dataSectionOffset + t.offset + t.byteLength <= ggufBytes.byteLength,
        `Tensor '${t.name}' must fit inside GGUF binary`,
      );

      const is1D = t.nDims <= 1;
      const isQuantizable2d = t.nDims >= 2 && t.elemCount >= 32 && t.elemCount % 32 === 0;
      if (is1D) {
        assert.equal(t.ggmlType, GGML_TYPE_F32, `Expected F32 type for 1D norm tensor ${t.name} in ${quantFormat}`);
        assert.equal(t.byteLength, 4 * t.elemCount, `F32 byte size mismatch for ${t.name}`);
      } else if (quantFormat === "f16" || !isQuantizable2d) {
        assert.equal(t.ggmlType, GGML_TYPE_F16, `Expected F16 type for ${t.name} in ${quantFormat}`);
        assert.equal(t.byteLength, 2 * t.elemCount, `F16 byte size mismatch for ${t.name}`);
      } else if (quantFormat === "q8_0") {
        assert.equal(t.ggmlType, GGML_TYPE_Q8_0, `Expected Q8_0 type for ${t.name}`);
        assert.equal(t.byteLength, (t.elemCount / 32) * 34, `Q8_0 byte size mismatch for ${t.name}`);
      } else {
        assert.equal(t.ggmlType, GGML_TYPE_Q4_0, `Expected Q4_0 type for ${t.name}`);
        assert.equal(t.byteLength, (t.elemCount / 32) * 18, `Q4_0 byte size mismatch for ${t.name}`);
      }

      const dequant = readGgufTensorF32(wasm, ggufBytes, t);
      assert.equal(dequant.length, t.elemCount);
      for (let i = 0; i < dequant.length; i++) {
        assert.ok(Number.isFinite(dequant[i]), `Non-finite dequantized weight in ${t.name}[${i}]`);
      }
    }

    const modelfile = generateOllamaModelfile({
      modelName: "modelscript-ollama-compat",
      ggufFilename: `modelscript-ollama-compat-${quantFormat}.gguf`,
    });
    assert.match(modelfile, new RegExp(`^FROM \\./modelscript-ollama-compat-${quantFormat}\\.gguf`, "m"));
  }

  console.log("[PASS] GGUF v3 llama.cpp / Ollama binary spec compliance (f16, q8_0, q4_0)");
}

function buildTestRecipe(): SlmTrainingRecipeV1 {
  return {
    schema: "modelscript.slm-recipe.v1",
    id: "webgpu-trainer-compat-test",
    name: "modelscript-nano-webgpu",
    target: "browser-webgpu",
    model: {
      mode: "nano-scratch",
      arch: "llama",
      vocabSize: 320,
      dim: 32,
      nLayers: 2,
      nHeads: 4,
      nKvHeads: 4,
      ffnDim: 64,
      seqLen: 32,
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
      epochs: 2,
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
}

async function testTrainerWithWebGpuAndDeviceLostFallback(wasm: SlmWasmHandle): Promise<void> {
  const recipe = buildTestRecipe();
  const corpus =
    "model ThermalRC parameter Real R = 100.0; parameter Real C = 0.01; equation R * C * der(v) + v = 0; end ThermalRC;\n".repeat(
      6,
    );
  const qaExamples: QaTrainingExample[] = [
    {
      id: "qa-1",
      question: "Define RC equation",
      answer: "R * C * der(v) + v = 0;",
      dialect: "modelica",
      compilerVerified: true,
      upvotes: 3,
    },
  ];
  const rlvrPrompts: RlvrPromptCase[] = [{ envId: "modelica-rc", seed: 7, prompt: "model RC\n" }];
  const verifier: RlvrVerifierFn = async (_prompt, completion) => ({
    reward: completion.length > 0 ? 1.0 : 0.0,
    passedGates: completion.length > 0 ? 1 : 0,
    diagnostics: [],
  });

  // 1. Happy path with injected mock WebGPU device
  const mock1 = createMockWebGpuDevice();
  const trainer1 = await WebGpuSlmTrainer.create(recipe, wasm, { gpuDevice: mock1.device, maxChunkMs: 40 });
  assert.equal(trainer1.getBackend(), "webgpu");
  assert.equal(trainer1.getCompiledShaderNames().length, 15);
  assert.ok(trainer1.getVramPlannedBytes() > 0);

  const progress1: SlmTrainerProgress[] = [];
  const fullRes = await trainer1.runFullPipeline({
    corpusTexts: [corpus],
    qaExamples,
    rlvrPrompts,
    verifier,
    onProgress: (ev) => progress1.push(ev),
  });

  assert.equal(fullRes.backend, "webgpu");
  assert.ok((fullRes.pretrain.gpuDispatches ?? 0) > 0, "pretrain must dispatch GPU compute passes");
  assert.ok((fullRes.pretrain.gpuSubmissions ?? 0) > 0, "pretrain must submit GPU chunks");
  assert.ok(
    (fullRes.sft.gpuDispatches ?? 0) > (fullRes.pretrain.gpuDispatches ?? 0),
    "sft must dispatch additional GPU compute passes",
  );
  assert.ok(
    (fullRes.rlvr.gpuDispatches ?? 0) > (fullRes.sft.gpuDispatches ?? 0),
    "rlvr must dispatch additional GPU compute passes",
  );
  assert.ok(
    (fullRes.gpuDispatches ?? 0) >= 21,
    `Expected >=21 GPU dispatches across 7 steps, got ${fullRes.gpuDispatches}`,
  );
  assert.ok((fullRes.gpuSubmissions ?? 0) >= 7, `Expected >=7 GPU submissions, got ${fullRes.gpuSubmissions}`);
  assert.ok(progress1.some((p) => p.backend === "webgpu" && (p.gpuDispatches ?? 0) > 0 && (p.gpuSubmissions ?? 0) > 0));
  assert.equal(fullRes.artifacts.validation.valid, true);

  trainer1.dispose();
  assert.equal(mock1.stats().deviceDestroyed, true);
  assert.ok(mock1.stats().buffersDestroyed > 0);

  // 2. Graceful fallback to wasm-simd when deviceLost triggers mid-pipeline
  const mock2 = createMockWebGpuDevice();
  const trainer2 = await WebGpuSlmTrainer.create(recipe, wasm, { gpuDevice: mock2.device });
  assert.equal(trainer2.getBackend(), "webgpu");

  const preMetrics = await trainer2.runPretrainStage([corpus]);
  assert.equal(trainer2.getBackend(), "webgpu");
  const dispatchesBeforeLoss = preMetrics.gpuDispatches ?? 0;
  const submitsBeforeLoss = preMetrics.gpuSubmissions ?? 0;
  assert.ok(dispatchesBeforeLoss > 0);
  assert.ok(submitsBeforeLoss > 0);

  // Trigger deviceLost before SFT stage
  mock2.triggerLost("destroyed");
  await Promise.resolve();
  await Promise.resolve();

  const sftProgress: SlmTrainerProgress[] = [];
  const sftMetrics = await trainer2.runSftStage(qaExamples, (ev) => sftProgress.push(ev));
  assert.equal(trainer2.getBackend(), "wasm-simd", "Trainer must fall back to wasm-simd on deviceLost");
  assert.ok(sftProgress.length > 0);
  assert.ok(sftProgress.every((ev) => ev.backend === "wasm-simd"));
  assert.equal(sftMetrics.gpuDispatches, dispatchesBeforeLoss, "No GPU dispatches should happen after deviceLost");
  assert.equal(sftMetrics.gpuSubmissions, submitsBeforeLoss, "No GPU submissions should happen after deviceLost");

  const rlvrMetrics = await trainer2.runRlvrStage(rlvrPrompts, verifier);
  assert.equal(trainer2.getBackend(), "wasm-simd");
  assert.equal(rlvrMetrics.steps, recipe.rlvr?.steps);
  assert.equal(rlvrMetrics.gpuDispatches, dispatchesBeforeLoss);

  trainer2.dispose();

  // 3. Graceful fallback when createCommandEncoder throws a device-lost error during dispatch
  const mock3 = createMockWebGpuDevice();
  const trainer3 = await WebGpuSlmTrainer.create(recipe, wasm, { gpuDevice: mock3.device });
  assert.equal(trainer3.getBackend(), "webgpu");
  mock3.setThrowOnEncode(true);

  const preProgress3: SlmTrainerProgress[] = [];
  const preMetrics3 = await trainer3.runPretrainStage([corpus], (ev) => preProgress3.push(ev));
  assert.equal(trainer3.getBackend(), "wasm-simd");
  assert.equal(preMetrics3.steps, recipe.pretrain?.steps);
  assert.ok(preProgress3.every((ev) => ev.backend === "wasm-simd"));
  trainer3.dispose();

  console.log("[PASS] WebGpuSlmTrainer WebGPU executor dispatch + deviceLost fallback to wasm-simd");
}

function testLiveOllamaSmokeIfAvailable(wasm: SlmWasmHandle): void {
  const ollamaBin = "/usr/bin/ollama";
  if (!fs.existsSync(ollamaBin)) {
    console.log("[SKIP] Live Ollama smoke check skipped (/usr/bin/ollama not found).");
    return;
  }
  try {
    execFileSync(ollamaBin, ["list"], { stdio: "ignore", timeout: 3000 });
  } catch {
    console.log("[SKIP] Live Ollama smoke check skipped (Ollama daemon not reachable).");
    return;
  }

  const cfg = {
    vocabSize: 320,
    dim: 64,
    nLayers: 1,
    nHeads: 4,
    nKvHeads: 4,
    ffnDim: 128,
    seqLen: 64,
    ropeFreqBase: 10000.0,
    rmsNormEps: 1e-5,
  };

  wasm.seedRng(11, 22, 33, 44);
  wasm.bpeInit(cfg.vocabSize);
  const corpus =
    "model ThermalRC parameter Real R = 100.0; parameter Real C = 0.01; equation R * C * der(v) + v = 0; end ThermalRC;\n".repeat(
      12,
    );
  wasm.trainBpe(corpus, cfg.vocabSize);
  const rc = wasm.exports.nano_init(cfg.vocabSize, cfg.dim, cfg.nLayers, cfg.nHeads, cfg.ffnDim, cfg.seqLen);
  assert.ok(rc >= 0, `nano_init failed with ${rc}`);

  const vocabTokens = wasm.getVocabTokens();
  const ggufBytes = exportNanoSlmToGguf(wasm, {
    modelName: "modelscript-slm-smoke",
    config: cfg,
    vocabTokens,
    quantFormat: "q4_0",
    bosTokenId: 1,
    eosTokenId: 2,
  });

  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const smokeDir = path.join(testDir, `.smoke-ollama-compat-${process.pid}`);
  const modelTag = `modelscript-slm-smoke-${process.pid}`;
  fs.mkdirSync(smokeDir, { recursive: true });

  try {
    const ggufPath = path.join(smokeDir, "smoke.gguf");
    const modelfilePath = path.join(smokeDir, "Modelfile");
    fs.writeFileSync(ggufPath, ggufBytes);
    fs.writeFileSync(
      modelfilePath,
      generateOllamaModelfile({
        modelName: modelTag,
        ggufFilename: "smoke.gguf",
      }),
    );

    execFileSync(ollamaBin, ["create", modelTag, "-f", modelfilePath], {
      cwd: smokeDir,
      stdio: "pipe",
      timeout: 30000,
    });
    const showOut = execFileSync(ollamaBin, ["show", modelTag], {
      cwd: smokeDir,
      encoding: "utf8",
      timeout: 15000,
    });
    assert.match(showOut, /architecture\s+llama/);
    assert.match(showOut, /quantization\s+Q4_0/);

    const runOut = execFileSync(ollamaBin, ["run", modelTag, "model RC"], {
      cwd: smokeDir,
      encoding: "utf8",
      timeout: 30000,
    });
    assert.ok(typeof runOut === "string");
    console.log("[PASS] Live Ollama create/show/run smoke check");
  } finally {
    try {
      execFileSync(ollamaBin, ["rm", modelTag], { stdio: "ignore", timeout: 10000 });
    } catch {
      // ignore cleanup error if create failed before registering tag
    }
    fs.rmSync(smokeDir, { recursive: true, force: true });
  }
}

async function main(): Promise<void> {
  const coreWasmUrl = new URL("../../dsl/dist/modelscript-core.wasm", import.meta.url);
  const fallbackWasmUrl = new URL("../build/release.wasm", import.meta.url);
  const wasmUrl = fs.existsSync(fileURLToPath(coreWasmUrl)) ? coreWasmUrl : fallbackWasmUrl;
  const wasmPath = fileURLToPath(wasmUrl);
  if (!fs.existsSync(wasmPath)) {
    console.log(`[SKIP] GGUF/WebGPU trainer compat tests skipped (${wasmPath} not built yet).`);
    return;
  }

  const wasm = await loadSlmWasm(wasmUrl);
  testGgufOllamaSpecCompliance(wasm);
  testLiveOllamaSmokeIfAvailable(wasm);
  await testTrainerWithWebGpuAndDeviceLostFallback(wasm);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
