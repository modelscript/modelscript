// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SlmTrainingRecipeV1 } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { GpuResidentNanoTrainer, loadSlmWasm, type WebGpuBufferLike, type WebGpuDeviceLike } from "../src/index.js";

function createMockWebGpuDevice(simulatedLoss = 2.125): {
  device: WebGpuDeviceLike;
  stats: () => {
    dispatches: number;
    submits: number;
    copyBytes: number[];
    mapReadSizes: number[];
    dispatchedShaders: string[];
  };
} {
  let dispatches = 0;
  let submits = 0;
  const copyBytes: number[] = [];
  const mapReadSizes: number[] = [];
  const dispatchedShaders: string[] = [];
  const bufferStorage = new Map<WebGpuBufferLike, Uint8Array>();

  const device: WebGpuDeviceLike = {
    queue: {
      writeBuffer: (buffer, bufferOffset, data) => {
        const raw =
          data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        const backing = bufferStorage.get(buffer);
        if (backing && bufferOffset + raw.byteLength <= backing.byteLength) {
          backing.set(raw, bufferOffset);
        }
      },
      submit: (cmdBufs) => {
        if (cmdBufs.length > 0) submits += 1;
      },
    },
    createShaderModule: ({ label }) => ({ label }),
    createBuffer: ({ size }) => {
      const backing = new Uint8Array(size);
      const buf: WebGpuBufferLike = {
        size,
        destroy: () => {},
        mapAsync: async (_mode, _offset, mapSize) => {
          mapReadSizes.push(mapSize ?? size);
        },
        getMappedRange: (offset = 0, rangeSize = size) => {
          const out = new ArrayBuffer(rangeSize);
          new Uint8Array(out).set(backing.subarray(offset, offset + rangeSize));
          return out;
        },
        unmap: () => {},
      };
      bufferStorage.set(buf, backing);
      return buf;
    },
    createComputePipelineAsync: async () => ({
      getBindGroupLayout: () => ({}),
    }),
    createBindGroup: ({ label }) => ({ label }),
    createCommandEncoder: () => ({
      beginComputePass: (desc) => {
        if (desc?.label) dispatchedShaders.push(desc.label);
        return {
          setPipeline: () => {},
          setBindGroup: () => {},
          dispatchWorkgroups: () => {
            dispatches += 1;
          },
          end: () => {},
        };
      },
      copyBufferToBuffer: (src, srcOff, dst, dstOff, copySize) => {
        copyBytes.push(copySize);
        const srcBacking = bufferStorage.get(src);
        const dstBacking = bufferStorage.get(dst);
        if (dstBacking && copySize === 4 && dstOff + 4 <= dstBacking.byteLength) {
          new DataView(dstBacking.buffer, dstBacking.byteOffset + dstOff, 4).setFloat32(0, simulatedLoss, true);
        } else if (srcBacking && dstBacking && dstOff + copySize <= dstBacking.byteLength) {
          dstBacking.set(srcBacking.subarray(srcOff, srcOff + copySize), dstOff);
        }
      },
      finish: () => ({ ok: true }),
    }),
  };

  return {
    device,
    stats: () => ({ dispatches, submits, copyBytes, mapReadSizes, dispatchedShaders }),
  };
}

const GPU_NANO_RECIPE: SlmTrainingRecipeV1 = {
  schema: "modelscript.slm-recipe.v1",
  id: "gpu-nano-scratch-test",
  name: "gpu-nano-scratch",
  target: "browser-webgpu",
  model: {
    mode: "nano-scratch",
    arch: "llama",
    vocabSize: 320,
    dim: 64,
    nLayers: 2,
    nHeads: 4,
    nKvHeads: 4,
    ffnDim: 128,
    seqLen: 24,
  },
  pretrain: {
    datasetRefs: ["@modelscript/tiny-engineering-chat-nano@0.1.0"],
    steps: 6,
    microBatchSize: 2,
    gradAccumSteps: 1,
    lr: 0.0025,
    warmupSteps: 1,
    weightDecay: 0.01,
  },
  export: {
    format: "gguf-q4_0",
    generateOllamaModelfile: true,
    registerInEditorChat: true,
  },
};

async function main(): Promise<void> {
  const coreWasmUrl = new URL("../../dsl/dist/modelscript-core.wasm", import.meta.url);
  const fallbackWasmUrl = new URL("../build/release.wasm", import.meta.url);
  const wasmUrl = fs.existsSync(fileURLToPath(coreWasmUrl)) ? coreWasmUrl : fallbackWasmUrl;
  if (!fs.existsSync(fileURLToPath(wasmUrl))) {
    console.log("[SKIP] GpuResidentNanoTrainer test skipped (modelscript-core.wasm/release.wasm not built).");
    return;
  }

  const wasm = await loadSlmWasm(wasmUrl);
  const mock = createMockWebGpuDevice(2.125);
  const gpuTrainer = await GpuResidentNanoTrainer.create(GPU_NANO_RECIPE, { gpuDevice: mock.device }, wasm);

  const statsBefore = gpuTrainer.getVramStats();
  assert.ok(statsBefore.vramWeightBytes > 0);
  assert.equal(statsBefore.vramWeightBytes, statsBefore.vramGradBytes);
  assert.equal(statsBefore.vramOptimizerBytes, statsBefore.vramWeightBytes * 2);

  // Build BPE merges from a small corpus and test runPretrainFromTokens
  wasm.bpeInit(320);
  wasm.trainBpe("<|user|> Fix M3001 in Servo.mo\n<|assistant|> J * der(w) + d * w = tau.<|end|>", 320);
  const merges = wasm.exportBpeMerges();
  assert.equal(gpuTrainer.loadPretrainedBpeMerges(merges), wasm.getVocabSize());

  const flatTokens = new Uint16Array(24 * 6);
  const enc = wasm.encodeBpe("<|user|> Hello\n<|assistant|> Hi.<|end|>");
  for (let i = 0; i < flatTokens.length; i++) {
    flatTokens[i] = enc[i % enc.length]!;
  }

  let stopNow = false;
  let probeSeen = false;
  const res = await gpuTrainer.runPretrainFromTokens(
    flatTokens,
    {
      steps: 10,
      microBatchSize: 2,
      durationBudgetMs: 10_000,
      lr: 0.003,
      probeIntervalSteps: 2,
      shouldStop: () => stopNow,
    },
    (ev) => {
      if (ev.sampleOutput !== undefined) probeSeen = true;
      if (ev.step >= 3) stopNow = true;
    },
  );

  assert.equal(res.metrics.steps, 3);
  assert.equal(res.metrics.finalLoss, 2.125);
  assert.equal(probeSeen, true);

  const gpuStats = mock.stats();
  assert.ok(
    gpuStats.dispatches > 100,
    `Expected full forward+backward+adamw GPU dispatches, got ${gpuStats.dispatches}`,
  );
  assert.ok(gpuStats.dispatchedShaders.includes("NANO_EMBED_FWD_WGSL"));
  assert.ok(gpuStats.dispatchedShaders.includes("NANO_EMBED_BWD_WGSL"));
  assert.ok(gpuStats.dispatchedShaders.includes("NANO_ROPE_BATCHED_FWD_WGSL"));
  assert.ok(gpuStats.dispatchedShaders.includes("NANO_ROPE_BATCHED_BWD_WGSL"));
  assert.ok(gpuStats.dispatchedShaders.includes("NANO_CAUSAL_ATTN_BATCHED_FWD_WGSL"));
  assert.ok(gpuStats.dispatchedShaders.includes("NANO_ATTN_BWD_PREP_WGSL"));
  assert.ok(gpuStats.dispatchedShaders.includes("NANO_CAUSAL_ATTN_BATCHED_BWD_WGSL"));
  assert.ok(gpuStats.dispatchedShaders.includes("NANO_VEC_ADD_INPLACE_WGSL"));
  assert.ok(gpuStats.dispatchedShaders.includes("ADAMW_STEP_WGSL"));
  // Verify only 4-byte scalar loss readbacks occurred during the 3 batched steps
  const fourByteMaps = gpuStats.mapReadSizes.filter((s) => s === 4);
  assert.equal(fourByteMaps.length, 3);

  const artifacts = await gpuTrainer.exportArtifacts("q4_0");
  assert.equal(artifacts.validation.valid, true);
  assert.ok(artifacts.ggufBytes.byteLength > 0);

  gpuTrainer.dispose();
  console.log(
    `[PASS] GpuResidentNanoTrainer full VRAM pretrain (${res.metrics.steps} steps, dispatches=${gpuStats.dispatches}, readback=4B/step)`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
