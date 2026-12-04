// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import {
  createWllamaOrWasmChatEngine,
  exportNanoSlmToGguf,
  GpuResidentQloraEngine,
  loadSlmWasm,
  parseGgufBinary,
  resolveWllamaWasmPaths,
  type WebGpuBufferLike,
  type WebGpuDeviceLike,
} from "../src/index.js";

function createMockReadbackWebGpuDevice(simulatedLoss = 1.375): {
  device: WebGpuDeviceLike;
  stats: () => {
    buffersCreated: number;
    buffersDestroyed: number;
    writeBufferBytes: number;
    dispatches: number;
    submits: number;
    copyBytes: number[];
    mapReadSizes: number[];
    dispatchedShaders: string[];
  };
} {
  let buffersCreated = 0;
  let buffersDestroyed = 0;
  let writeBufferBytes = 0;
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
        writeBufferBytes += raw.byteLength;
        const backing = bufferStorage.get(buffer);
        if (backing && bufferOffset + raw.byteLength <= backing.byteLength) {
          backing.set(raw, bufferOffset);
        }
      },
      submit: (cmdBufs) => {
        submits += cmdBufs.length > 0 ? 1 : 0;
      },
    },
    createShaderModule: ({ label }) => ({ label }),
    createBuffer: ({ size }) => {
      buffersCreated += 1;
      let destroyed = false;
      const backing = new Uint8Array(size);
      const buf: WebGpuBufferLike = {
        size,
        destroy: () => {
          if (!destroyed) {
            destroyed = true;
            buffersDestroyed += 1;
          }
        },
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
        if (desc?.label) {
          dispatchedShaders.push(desc.label);
        }
        return {
          setPipeline: () => {},
          setBindGroup: () => {},
          dispatchWorkgroups: () => {
            dispatches += 1;
          },
          end: () => {},
        };
      },
      copyBufferToBuffer: (_src, _srcOff, dst, dstOff, copySize) => {
        copyBytes.push(copySize);
        const dstBacking = bufferStorage.get(dst);
        if (dstBacking && copySize === 4 && dstOff + 4 <= dstBacking.byteLength) {
          new DataView(dstBacking.buffer, dstBacking.byteOffset + dstOff, 4).setFloat32(0, simulatedLoss, true);
        }
      },
      finish: () => ({ ok: true }),
    }),
  };

  return {
    device,
    stats: () => ({
      buffersCreated,
      buffersDestroyed,
      writeBufferBytes,
      dispatches,
      submits,
      copyBytes,
      mapReadSizes,
      dispatchedShaders,
    }),
  };
}

async function testGpuQloraVramEngine(): Promise<void> {
  const coreWasmUrl = new URL("../../dsl/dist/modelscript-core.wasm", import.meta.url);
  const fallbackWasmUrl = new URL("../build/release.wasm", import.meta.url);
  const wasmUrl = fs.existsSync(fileURLToPath(coreWasmUrl)) ? coreWasmUrl : fallbackWasmUrl;
  const wasmPath = fileURLToPath(wasmUrl);
  if (!fs.existsSync(wasmPath)) {
    console.log(`[SKIP] GPU QLoRA VRAM tests skipped (${wasmPath} not built yet).`);
    return;
  }

  const wasm = await loadSlmWasm(wasmUrl);

  const cfg = {
    vocabSize: 256,
    dim: 64,
    nLayers: 2,
    nHeads: 4,
    nKvHeads: 4,
    ffnDim: 128,
    seqLen: 16,
    ropeFreqBase: 10000.0,
    rmsNormEps: 1e-5,
  };

  wasm.seedRng(7, 11, 13, 17);
  wasm.bpeInit(cfg.vocabSize);
  const rc = wasm.exports.nano_init(cfg.vocabSize, cfg.dim, cfg.nLayers, cfg.nHeads, cfg.ffnDim, cfg.seqLen);
  assert.ok(rc >= 0, `nano_init failed with ${rc}`);

  const vocabTokens = wasm.getVocabTokens();
  const ggufBytes = exportNanoSlmToGguf(wasm, {
    modelName: "gpu-qlora-q4-test",
    config: cfg,
    vocabTokens,
    quantFormat: "q4_0",
  });
  const parsedGguf = parseGgufBinary(wasm, ggufBytes);

  // Guard against any accidental CPU dequantization during loadBaseGgufToVram
  const origDequantQ4 = wasm.dequantizeQ4_0.bind(wasm);
  const origDequantQ8 = wasm.dequantizeQ8_0.bind(wasm);
  const origDequantF16 = wasm.dequantizeF16.bind(wasm);
  wasm.dequantizeQ4_0 = () => {
    throw new Error("loadBaseGgufToVram must NOT dequantize Q4_0 weights on CPU");
  };
  wasm.dequantizeQ8_0 = () => {
    throw new Error("loadBaseGgufToVram must NOT dequantize Q8_0 weights on CPU");
  };
  wasm.dequantizeF16 = () => {
    throw new Error("loadBaseGgufToVram must NOT dequantize F16 weights on CPU");
  };

  const mock = createMockReadbackWebGpuDevice(1.375);
  const engine = await GpuResidentQloraEngine.create(mock.device, wasm, {
    layers: cfg.nLayers,
    dim: cfg.dim,
    ffnDim: cfg.ffnDim,
    vocabSize: cfg.vocabSize,
    seqLen: cfg.seqLen,
    nHeads: cfg.nHeads,
    nKvHeads: cfg.nKvHeads,
    rank: 4,
    alpha: 8.0,
    lr: 1e-4,
    maxChunkMs: 40,
  });

  try {
    engine.loadBaseGgufToVram(parsedGguf, ggufBytes);
  } finally {
    wasm.dequantizeQ4_0 = origDequantQ4;
    wasm.dequantizeQ8_0 = origDequantQ8;
    wasm.dequantizeF16 = origDequantF16;
  }

  const preStepStats = engine.getVramStats();
  assert.ok(preStepStats.vramBaseBytes > 0, "vramBaseBytes must be > 0 after loadBaseGgufToVram");
  assert.ok(preStepStats.vramLoraBytes > 0, "vramLoraBytes must be > 0 after loadBaseGgufToVram");
  assert.ok(preStepStats.vramOptimizerBytes > 0, "vramOptimizerBytes must be > 0 after loadBaseGgufToVram");
  assert.ok(preStepStats.vramActivationBytes > 0, "vramActivationBytes must be > 0");
  assert.equal(
    preStepStats.totalVramBytes,
    preStepStats.vramBaseBytes +
      preStepStats.vramLoraBytes +
      preStepStats.vramOptimizerBytes +
      preStepStats.vramActivationBytes,
  );
  assert.equal(preStepStats.cpuHeapReadbackBytes, 0);

  const tokenIds = new Int32Array(cfg.seqLen);
  const targetIds = new Int32Array(cfg.seqLen);
  const lossMask = new Uint8Array(cfg.seqLen);
  for (let i = 0; i < cfg.seqLen; i++) {
    tokenIds[i] = (i * 7 + 1) % cfg.vocabSize;
    targetIds[i] = (i * 7 + 2) % cfg.vocabSize;
    lossMask[i] = i >= 4 ? 1 : 0;
  }

  const step1 = await engine.stepVramForwardBackward(tokenIds, targetIds, lossMask);
  assert.ok(Math.abs(step1.loss - 1.375) < 1e-5, `Expected scalar loss 1.375, got ${step1.loss}`);
  assert.equal(step1.cpuHeapReadbackBytes, 4, "Each step must read back strictly 4 bytes");
  assert.ok(step1.gpuDispatches >= 12, `Expected >= 12 GPU dispatches per step, got ${step1.gpuDispatches}`);
  assert.ok(step1.gpuSubmissions >= 1, "Expected >= 1 GPU submission per step");

  const statsAfter1 = engine.getVramStats();
  assert.equal(statsAfter1.cpuHeapReadbackBytes, 4);
  assert.equal(statsAfter1.gpuDispatches, step1.gpuDispatches);

  // Verify core forward, backward, and AdamW shaders were all dispatched
  const shaders = new Set(mock.stats().dispatchedShaders);
  for (const required of [
    "RMSNORM_FWD_WGSL",
    "GEMM_Q4_LORA_WGSL",
    "ROPE_FWD_WGSL",
    "CAUSAL_GQA_ATTN_WGSL",
    "SWIGLU_FWD_WGSL",
    "MASKED_XENT_LOSS_WGSL",
    "SWIGLU_BWD_WGSL",
    "CAUSAL_GQA_ATTN_BWD_WGSL",
    "ROPE_BWD_WGSL",
    "GEMM_BWD_X_WGSL",
    "GEMM_BWD_W_WGSL",
    "RMSNORM_BWD_WGSL",
    "ADAMW_STEP_WGSL",
  ]) {
    assert.ok(shaders.has(required), `Missing expected dispatch for shader '${required}'`);
  }

  const step2 = await engine.stepVramForwardBackward(tokenIds, targetIds, lossMask);
  assert.equal(step2.cpuHeapReadbackBytes, 4);
  assert.ok(step2.gpuDispatches - step1.gpuDispatches >= 12);

  const statsAfter2 = engine.getVramStats();
  assert.equal(statsAfter2.cpuHeapReadbackBytes, 8, "Cumulative readback after 2 steps must be 8 bytes (4B/step)");
  assert.deepEqual(mock.stats().copyBytes, [4, 4], "Only 4-byte scalar loss copies should occur");
  assert.deepEqual(mock.stats().mapReadSizes, [4, 4], "Only 4-byte mapAsync readbacks should occur");

  engine.dispose();
  assert.equal(
    mock.stats().buffersDestroyed,
    mock.stats().buffersCreated,
    `Expected all ${mock.stats().buffersCreated} GPU buffers to be destroyed on dispose()`,
  );

  // Verify self-hosted /wllama/ wasmPaths resolution & injection
  const defaultPaths = resolveWllamaWasmPaths();
  assert.equal(defaultPaths["single-thread/wllama.wasm"], "/wllama/single-thread/wllama.wasm");
  assert.equal(defaultPaths["multi-thread/wllama.wasm"], "/wllama/multi-thread/wllama.wasm");

  const customPaths = resolveWllamaWasmPaths({
    "single-thread/wllama.wasm": "/assets/wllama/st.wasm",
  });
  assert.equal(customPaths["single-thread/wllama.wasm"], "/assets/wllama/st.wasm");
  assert.equal(customPaths["multi-thread/wllama.wasm"], "/wllama/multi-thread/wllama.wasm");

  if (typeof Blob !== "undefined") {
    let capturedPaths: Record<string, string> | undefined;
    const globalRec = globalThis as Record<string, unknown>;
    const prevWllama = globalRec["Wllama"];
    globalRec["Wllama"] = class MockWllama {
      constructor(paths?: Record<string, string>) {
        capturedPaths = paths;
      }
      async loadModel(): Promise<void> {}
      async createCompletion(): Promise<string> {
        return "ok";
      }
      async exit(): Promise<void> {}
    };
    try {
      const chat = await createWllamaOrWasmChatEngine({
        ggufBytes,
        wasm,
        modelName: "wllama-path-test",
        preferWllama: true,
        wasmPaths: { "multi-thread/wllama.wasm": "/wllama/custom-mt.wasm" },
      });
      assert.equal(chat.backend, "wllama");
      assert.equal(capturedPaths?.["single-thread/wllama.wasm"], "/wllama/single-thread/wllama.wasm");
      assert.equal(capturedPaths?.["multi-thread/wllama.wasm"], "/wllama/custom-mt.wasm");
      await chat.dispose?.();
    } finally {
      if (prevWllama === undefined) {
        delete globalRec["Wllama"];
      } else {
        globalRec["Wllama"] = prevWllama;
      }
    }
  }

  console.log(
    `[PASS] GpuResidentQloraEngine Q4_0 VRAM residency (base=${preStepStats.vramBaseBytes}B, lora=${preStepStats.vramLoraBytes}B, opt=${preStepStats.vramOptimizerBytes}B, readback=4B/step, dispatches=${step1.gpuDispatches}/step)`,
  );
}

testGpuQloraVramEngine().catch((err) => {
  console.error(err);
  process.exit(1);
});
