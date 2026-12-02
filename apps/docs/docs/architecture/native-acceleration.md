---
title: "Native Acceleration Layer (@modelscript/native)"
description: "Platform-native wasm2c CPU SIMD kernels, Dawn WebGPU runtime, and NVRTC/hipRTC hardware FP64 GPU execution for Desktop VS Code and Cloud HPC."
---

# Native Acceleration Layer (`@modelscript/native`)

While ModelScript executes 100% inside pure WebAssembly and WebGPU in browser environments, **`@modelscript/native`** (`packages/native/`) provides an optional platform-native acceleration layer for Desktop VS Code extension hosts and headless Cloud HPC / Slurm workers.

---

## Architecture & Backends

1. **`wasm2c` Ahead-of-Time CPU Kernels**:
   - Transpiles `@modelscript/runtime` and `@modelscript/simulate` AssemblyScript native targets (`asbuild:native`) into portable C99 via `wasm2c` and compiles N-API native bindings with CMake (`AVX2`/`FMA` on x86_64, `NEON` on ARM64, `-march=native` on HPC nodes).
2. **Dawn WebGPU Runtime (`MS_ENABLE_DAWN=ON`)**:
   - Native C++ WebGPU runtime targeting Metal (macOS), DirectX 12 (Windows), and headless Vulkan (Linux/HPC) with zero-copy buffer uploads directly from `wasm2c` linear memory.
3. **Hardware FP64 CUDA / HIP Kernels (`MS_ENABLE_CUDA=ON` / `MS_ENABLE_HIP=ON`)**:
   - Performs in-process `NVRTC` / `hipRTC` compilation of IEEE-754 `double` (`fp64`) GPU kernels emitted by `cuda-codegen.ts` for datacenter accelerators (NVIDIA A100/H100, AMD MI300X).
4. **Strict Browser & Web Isolation**:
   - Conditional `package.json#exports` resolves the `"browser"` condition to `./dist/browser-stub.js`, guaranteeing that `apps/web`, `apps/docs`, and `modelscript-web.vsix` remain 100% pure WebAssembly with zero native binary dependencies.

---

## Build & Parity Verification

```bash
# Transpile AssemblyScript native targets -> C99 + N-API bindings and compile with CMake
pnpm --filter @modelscript/native run build:native

# Build TypeScript loader
pnpm --filter @modelscript/native run build

# Run bit-exact native vs. WASM parity tests
npx tsx --test packages/native/tests/native-parity.test.ts
```

---

## Sharded Execution Mode (`msx-hpc-worker`)

The standalone native worker binary (`msx-hpc-worker`) supports sharded batch execution directly from `shards/shard-<idx>.json` manifests generated for Slurm job arrays and Kubernetes Indexed Jobs ([Sharded Polyglot HPC Sweeps](../guide/hpc-batch-sweeps.md)).

### CLI Flags

| Flag                   | Description                                                                                                                                                                                                                                                                                                          |
| :--------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--manifest <path>`    | Path to the shard JSON manifest (`sweepId`, `templateId`, `shardIndex`, `shardCount`, `sampleCount` / `samples[]`, `metrics[]`). Also accepts `--manifest=<path>`.                                                                                                                                                   |
| `--shard-index <N>`    | Explicit non-negative integer shard index override. Also accepts `--shard-index=<N>`.                                                                                                                                                                                                                                |
| `--shard-count <M>`    | Explicit non-negative integer total shard count override (falls back to manifest `shardCount` when omitted). Also accepts `--shard-count=<M>`.                                                                                                                                                                       |
| `--out-summary <path>` | Output path for the reduced shard summary JSON (`shardIndex`, `shardCount`, `status`, `completedSamples`, `failedSamples`, `durationMs`, per-metric `min`/`max`/`mean`/`p95`/`violationCount`, and `workerBackend: "wasm2c-native"`). Falls back to `--out <path>` or `stdout`. Also accepts `--out-summary=<path>`. |
| `--out-tsv <path>`     | Optional output path for a tab-separated metric summary (`metric`, `min`, `max`, `mean`, `p95`, `violationCount`). Also accepts `--out-tsv=<path>`.                                                                                                                                                                  |

### Shard Index Resolution Precedence

When `--manifest <path>` is executed, `msx-hpc-worker` resolves the active `shardIndex` in the following strict order:

1. `--shard-index <N>` CLI flag
2. `SLURM_ARRAY_TASK_ID` environment variable (when non-empty and a valid non-negative integer)
3. `JOB_COMPLETION_INDEX` environment variable (Kubernetes Indexed Job pod index, when non-empty and a valid non-negative integer)
4. Top-level `shardIndex` field in the JSON manifest
5. `0` (default fallback)

```bash
# Example: Kubernetes Indexed Job / Slurm array worker invocation
msx-hpc-worker \
  --manifest /var/lib/modelscript/offline-bundle/shards/shard-0.json \
  --shard-count 40 \
  --out-summary /tmp/shard-summary.json \
  --out-tsv /tmp/shard-metrics.tsv
```
