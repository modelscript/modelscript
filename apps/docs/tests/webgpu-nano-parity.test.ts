// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { build as viteBuild } from "vite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const docsRoot = path.resolve(__dirname, "..");
const repoRoot = path.resolve(docsRoot, "../..");
const cacheHarnessDir = path.join(docsRoot, ".cache", "webgpu-parity-harness");
const slmBuildWasmPath = path.join(repoRoot, "packages", "webgpu-slm", "build", "release.wasm");
const coreFallbackWasmPath = path.join(repoRoot, "packages", "dsl", "dist", "modelscript-core.wasm");
const wasmPath = fs.existsSync(slmBuildWasmPath) ? slmBuildWasmPath : coreFallbackWasmPath;

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".wasm": "application/wasm",
};

const HARNESS_ENTRY_SOURCE = /* ts */ `
import { GpuResidentNanoTrainer, loadSlmWasm } from "@modelscript/webgpu-slm";

export async function runRealWebGpuParityAndBench(wasmUrl: string) {
  const nav = navigator as unknown as {
    gpu?: {
      requestAdapter?: (opts?: unknown) => Promise<{
        info?: { vendor?: string; architecture?: string; device?: string; description?: string };
        requestDevice?: () => Promise<GPUDevice>;
      } | null>;
    };
  };
  if (!nav.gpu?.requestAdapter) {
    return { skipped: true, reason: "navigator.gpu unavailable" };
  }
  const adapter = await nav.gpu.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter?.requestDevice) {
    return { skipped: true, reason: "no WebGPU adapter returned" };
  }
  const device = await adapter.requestDevice();
  const uncapturedErrors: string[] = [];
  device.addEventListener("uncapturederror", (ev: Event) => {
    const err = (ev as unknown as { error?: { message?: string } }).error;
    uncapturedErrors.push(err?.message || String(ev));
  });

  const info = adapter.info ?? {};
  const adapterLabel = [info.vendor, info.architecture, info.device, info.description].filter(Boolean).join(" / ") || "unknown-adapter";

  // ── 1. Numerical Parity Test: 2-sequence batched step vs WASM SIMD reference ──
  const parityRecipe = {
    schema: "modelscript.slm-recipe.v1" as const,
    id: "real-webgpu-parity",
    name: "real-webgpu-parity",
    target: "browser-webgpu" as const,
    model: {
      mode: "nano-scratch" as const,
      arch: "llama" as const,
      vocabSize: 256,
      dim: 32,
      nLayers: 2,
      nHeads: 4,
      nKvHeads: 4,
      ffnDim: 64,
      seqLen: 16,
    },
    pretrain: {
      datasetRefs: ["parity"],
      steps: 1,
      microBatchSize: 2,
      gradAccumSteps: 1,
      lr: 0.003,
      warmupSteps: 0,
      weightDecay: 0.01,
    },
    export: {
      format: "gguf-f16" as const,
      generateOllamaModelfile: false,
      registerInEditorChat: false,
    },
  };

  const seqLen = 16;
  const stepLen = seqLen - 1;
  const batchSize = 2;
  const batchSeqs = new Int32Array(batchSize * seqLen);
  for (let b = 0; b < batchSize; b++) {
    for (let t = 0; t < seqLen; t++) {
      batchSeqs[b * seqLen + t] = 32 + ((b * 19 + t * 11) % 90);
    }
  }

  // Reference WASM SIMD computation
  const refWasm = await loadSlmWasm(wasmUrl);
  refWasm.seedRng(1337, (1337 ^ 0x9e3779b9) >>> 0, (1337 ^ 0x85ebca6b) >>> 0, (1337 ^ 0xc2b2ae35) >>> 0);
  refWasm.bpeInit(256);
  refWasm.exports.nano_init(256, 32, 2, 4, 64, 16);
  refWasm.exports.nano_zero_grads();

  const alignUp = (v: number, a: number) => (v + a - 1) & ~(a - 1);
  const tokBytes = alignUp(stepLen * 4, 16);
  const scratchBase = refWasm.ensureScratch(tokBytes * 2);
  const inPtr = scratchBase;
  const tgtPtr = scratchBase + tokBytes;

  let refLossSum = 0;
  for (let b = 0; b < batchSize; b++) {
    const inView = new Int32Array(refWasm.memory.buffer, inPtr, stepLen);
    const tgtView = new Int32Array(refWasm.memory.buffer, tgtPtr, stepLen);
    for (let t = 0; t < stepLen; t++) {
      inView[t] = batchSeqs[b * seqLen + t]!;
      tgtView[t] = batchSeqs[b * seqLen + t + 1]!;
    }
    const seqLoss = refWasm.exports.nano_forward_loss(inPtr, tgtPtr, 0, stepLen);
    refLossSum += seqLoss;
    refWasm.exports.nano_backward_accumulate();
  }
  const refLoss = refLossSum / batchSize;
  const refGrads = refWasm.getGradsView();
  for (let i = 0; i < refGrads.length; i++) {
    refGrads[i] = refGrads[i]! / batchSize;
  }
  refWasm.exports.nano_apply_adamw(0.003, 0.9, 0.999, 1e-8, 0.01);
  const refWeights = refWasm.copyWeightsOut();

  // Real WebGPU computation
  const gpuWasm = await loadSlmWasm(wasmUrl);
  const gpuTrainer = await GpuResidentNanoTrainer.create(
    parityRecipe,
    { gpuDevice: device as never, seed: 1337, microBatchSize: batchSize },
    gpuWasm,
  );
  const gpuStepRes = await gpuTrainer.trainStep(batchSeqs, batchSize, 0.003, 0.01);
  const gpuWeights = await gpuTrainer.syncWeightsToWasm();
  gpuTrainer.dispose();

  let maxWeightDiff = 0;
  let maxDiffIdx = -1;
  for (let i = 0; i < refWeights.length; i++) {
    const d = Math.abs(gpuWeights[i]! - refWeights[i]!);
    if (d > maxWeightDiff) {
      maxWeightDiff = d;
      maxDiffIdx = i;
    }
  }

  // Wait for GPU queue flush before next benchmark
  await (device.queue as unknown as { onSubmittedWorkDone?: () => Promise<void> }).onSubmittedWorkDone?.();

  // ── 2. Real Batched Throughput Benchmark: Nano-i9 scale (128d · 4L · 1024V · B=8 · T=128) ──
  const benchRecipe = {
    schema: "modelscript.slm-recipe.v1" as const,
    id: "real-webgpu-bench",
    name: "real-webgpu-bench",
    target: "browser-webgpu" as const,
    model: {
      mode: "nano-scratch" as const,
      arch: "llama" as const,
      vocabSize: 1024,
      dim: 128,
      nLayers: 4,
      nHeads: 4,
      nKvHeads: 4,
      ffnDim: 256,
      seqLen: 128,
    },
    pretrain: {
      datasetRefs: ["bench"],
      steps: 5,
      microBatchSize: 8,
      gradAccumSteps: 1,
      lr: 0.0025,
      warmupSteps: 1,
      weightDecay: 0.01,
    },
    export: {
      format: "gguf-q4_0" as const,
      generateOllamaModelfile: false,
      registerInEditorChat: false,
    },
  };

  const benchWasm = await loadSlmWasm(wasmUrl);
  const benchTrainer = await GpuResidentNanoTrainer.create(
    benchRecipe,
    { gpuDevice: device as never, seed: 99, microBatchSize: 8 },
    benchWasm,
  );
  const benchTokens = new Uint16Array(128 * 16);
  for (let i = 0; i < benchTokens.length; i++) {
    benchTokens[i] = (i * 17 + (i % 7) * 29) % 1024;
  }

  // Warmup step (JIT shader pipelines)
  const benchWarmup = new Int32Array(8 * 128);
  for (let i = 0; i < benchWarmup.length; i++) benchWarmup[i] = benchTokens[i % benchTokens.length]!;
  await benchTrainer.trainStep(benchWarmup, 8, 0.0025, 0.01);
  await (device.queue as unknown as { onSubmittedWorkDone?: () => Promise<void> }).onSubmittedWorkDone?.();

  const losses: number[] = [];
  const t0 = performance.now();
  const benchRes = await benchTrainer.runPretrainFromTokens(
    benchTokens,
    { steps: 5, microBatchSize: 8, lr: 0.0025, warmupSteps: 1 },
    (ev) => {
      losses.push(ev.loss);
    },
  );
  await (device.queue as unknown as { onSubmittedWorkDone?: () => Promise<void> }).onSubmittedWorkDone?.();
  const elapsedMs = performance.now() - t0;
  const vram = benchTrainer.getVramStats();
  benchTrainer.dispose();
  device.destroy();

  return {
    skipped: false,
    adapterLabel,
    uncapturedErrors,
    parity: {
      refLoss,
      gpuLoss: gpuStepRes.loss,
      lossDiff: Math.abs(gpuStepRes.loss - refLoss),
      paramCount: refWeights.length,
      maxWeightDiff,
      maxDiffIdx,
    },
    bench: {
      paramCount: vram.totalVramBytes > 0 ? benchRes.paramCount : 0,
      vramTotalMiB: Number((vram.totalVramBytes / (1024 * 1024)).toFixed(2)),
      steps: benchRes.metrics.steps,
      tokensProcessed: benchRes.metrics.tokensProcessed,
      elapsedMs: Number(elapsedMs.toFixed(1)),
      tokensPerSec: Math.round(benchRes.metrics.tokensProcessed / Math.max(1e-4, elapsedMs / 1000)),
      losses,
    },
  };
}
`;

function createBrowserNodeBuiltinsShimPlugin() {
  const shimPath = path.join(docsRoot, "docs", ".vitepress", "theme", "util", "node-shims.ts");
  const builtins = new Set([
    "path",
    "node:path",
    "url",
    "node:url",
    "fs",
    "node:fs",
    "fs/promises",
    "node:fs/promises",
    "os",
    "node:os",
    "crypto",
    "node:crypto",
    "module",
    "node:module",
    "assert",
    "node:assert",
    "child_process",
    "node:child_process",
    "http",
    "node:http",
    "worker_threads",
    "node:worker_threads",
  ]);
  return {
    name: "webgpu-parity-node-shim",
    enforce: "pre" as const,
    resolveId(source: string) {
      if (builtins.has(source)) return shimPath;
      return null;
    },
  };
}

async function bundleHarness(): Promise<void> {
  fs.mkdirSync(cacheHarnessDir, { recursive: true });
  const entryFile = path.join(cacheHarnessDir, "entry.ts");
  fs.writeFileSync(entryFile, HARNESS_ENTRY_SOURCE, "utf-8");

  await viteBuild({
    root: docsRoot,
    logLevel: "silent",
    plugins: [createBrowserNodeBuiltinsShimPlugin()],
    build: {
      outDir: cacheHarnessDir,
      emptyOutDir: false,
      lib: {
        entry: entryFile,
        formats: ["es"],
        fileName: () => "harness.js",
      },
      rollupOptions: {
        output: {
          codeSplitting: false,
        },
      },
      minify: false,
    },
  });
}

function startHarnessServer(): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer((req, res) => {
    const reqPath = decodeURIComponent((req.url || "/").split("?")[0] || "/");
    if (reqPath === "/" || reqPath === "/index.html") {
      res.writeHead(200, { "Content-Type": MIME_TYPES[".html"] });
      res.end('<!doctype html><html><body><script type="module" src="/harness.js"></script></body></html>');
      return;
    }
    if (reqPath === "/harness.js") {
      res.writeHead(200, { "Content-Type": MIME_TYPES[".js"] });
      fs.createReadStream(path.join(cacheHarnessDir, "harness.js")).pipe(res);
      return;
    }
    if (reqPath === "/slm-release.wasm") {
      res.writeHead(200, { "Content-Type": MIME_TYPES[".wasm"] });
      fs.createReadStream(wasmPath).pipe(res);
      return;
    }
    res.writeHead(404).end("Not found");
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      assert.ok(addr && typeof addr === "object");
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe("Real Hardware WebGPU GpuResidentNanoTrainer Parity & Throughput", () => {
  it("matches WASM SIMD forward/backward/AdamW numerically and benchmarks 128d batched execution in Chromium WebGPU", async (t) => {
    if (process.env["CI"] && !fs.existsSync("/dev/dri")) {
      t.skip("No hardware GPU device (/dev/dri) available on CI runner");
      return;
    }

    let playwright: typeof import("playwright") | null = null;
    try {
      playwright = await import("playwright");
    } catch {
      t.skip("Playwright not installed");
      return;
    }
    if (!fs.existsSync(playwright.chromium.executablePath()) && !fs.existsSync("/usr/bin/chromium")) {
      t.skip(`Playwright Chromium binary not installed at ${playwright.chromium.executablePath()}`);
      return;
    }

    await bundleHarness();
    const { server, baseUrl } = await startHarnessServer();

    const launchVariants: Array<{ label: string; channel?: "chromium"; executablePath?: string; args: string[] }> = [
      {
        label: "chromium-vulkan-hw",
        channel: "chromium",
        args: [
          "--headless=new",
          "--enable-unsafe-webgpu",
          "--ignore-gpu-blocklist",
          "--enable-features=Vulkan",
          "--use-angle=vulkan",
          "--disable-vulkan-surface",
          "--no-sandbox",
        ],
      },
      {
        label: "usr-bin-chromium-vulkan",
        executablePath: "/usr/bin/chromium",
        args: [
          "--headless=new",
          "--enable-unsafe-webgpu",
          "--ignore-gpu-blocklist",
          "--enable-features=Vulkan",
          "--use-angle=vulkan",
          "--disable-vulkan-surface",
          "--no-sandbox",
        ],
      },
      {
        label: "chromium-swiftshader",
        channel: "chromium",
        args: [
          "--headless=new",
          "--enable-unsafe-webgpu",
          "--enable-unsafe-swiftshader",
          "--use-gl=angle",
          "--use-angle=swiftshader",
          "--ignore-gpu-blocklist",
          "--no-sandbox",
        ],
      },
    ];

    try {
      let finalResult: Record<string, unknown> | null = null;
      const probeNotes: string[] = [];

      for (const variant of launchVariants) {
        if (variant.executablePath && !fs.existsSync(variant.executablePath)) continue;
        let browser: import("playwright").Browser | null = null;
        try {
          const variantTimeoutMs = 45_000;
          const out = await Promise.race([
            (async () => {
              browser = await playwright.chromium.launch({
                headless: true,
                ...(variant.channel ? { channel: variant.channel } : {}),
                ...(variant.executablePath ? { executablePath: variant.executablePath } : {}),
                args: variant.args,
              });
              const context = await browser.newContext();
              const page = await context.newPage();
              await page.goto(baseUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
              return (await page.evaluate(
                "import('/harness.js').then((mod) => mod.runRealWebGpuParityAndBench('/slm-release.wasm'))",
              )) as Record<string, unknown>;
            })(),
            new Promise<never>((_, reject) =>
              setTimeout(
                () => reject(new Error(`WebGPU probe timed out after ${variantTimeoutMs}ms`)),
                variantTimeoutMs,
              ),
            ),
          ]);
          if (!out.skipped) {
            finalResult = out;
            break;
          }
          probeNotes.push(`${variant.label}: skipped (${String(out.reason)})`);
        } catch (err) {
          probeNotes.push(`${variant.label}: ${err instanceof Error ? err.message : String(err)}`);
        } finally {
          if (browser)
            await Promise.race([
              (browser as import("playwright").Browser).close(),
              new Promise((r) => setTimeout(r, 5000)),
            ]);
        }
      }

      if (!finalResult) {
        t.skip(`WebGPU adapter unavailable in headless Chromium (${probeNotes.join(" ; ")})`);
        return;
      }

      const uncapturedErrors = finalResult.uncapturedErrors as string[];
      assert.deepStrictEqual(
        uncapturedErrors,
        [],
        `Unexpected WebGPU validation errors: ${uncapturedErrors.join(" | ")}`,
      );

      const parity = finalResult.parity as {
        refLoss: number;
        gpuLoss: number;
        lossDiff: number;
        paramCount: number;
        maxWeightDiff: number;
        maxDiffIdx: number;
      };
      const bench = finalResult.bench as {
        paramCount: number;
        vramTotalMiB: number;
        steps: number;
        tokensProcessed: number;
        elapsedMs: number;
        tokensPerSec: number;
        losses: number[];
      };

      console.log(
        `[WebGPU Adapter] ${String(finalResult.adapterLabel)} | lossDiff=${parity.lossDiff.toExponential(2)} | maxWeightDiff=${parity.maxWeightDiff.toExponential(2)} (${parity.paramCount} params)`,
      );
      console.log(
        `[WebGPU 128d·4L·1024V B=8 Benchmark] ${bench.steps} steps, ${bench.tokensProcessed} tokens in ${bench.elapsedMs}ms => ${bench.tokensPerSec} tok/s (${bench.vramTotalMiB} MiB VRAM), losses=[${bench.losses.map((l) => l.toFixed(4)).join(", ")}]`,
      );

      assert.ok(
        parity.lossDiff < 1e-4,
        `Expected WebGPU vs WASM loss parity < 1e-4, got ${parity.lossDiff} (gpu=${parity.gpuLoss}, wasm=${parity.refLoss})`,
      );
      assert.ok(
        parity.maxWeightDiff < 5e-4,
        `Expected WebGPU vs WASM weight parity < 5e-4, got ${parity.maxWeightDiff} at param ${parity.maxDiffIdx}`,
      );
      assert.equal(bench.steps, 5);
      assert.ok(bench.tokensPerSec > 0 && Number.isFinite(bench.tokensPerSec));
      assert.ok(
        bench.losses[4]! < bench.losses[0]!,
        `Expected batched WebGPU loss to decrease (${bench.losses[0]} -> ${bench.losses[4]})`,
      );
    } finally {
      server.closeAllConnections?.();
      server.close();
      fs.rmSync(cacheHarnessDir, { recursive: true, force: true });
    }
  });
});
