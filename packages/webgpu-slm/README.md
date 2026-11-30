<div align="center"><b>بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ</b></div>
<div align="center">In the name of Allah, the Compassionate, the Merciful</div>

# `@modelscript/webgpu-slm`

AssemblyScript WASM and WebGPU Small Language Model (SLM) runtime, browser-native QLoRA/GRPO trainer, GGUF/Ollama exporter, OPFS checkpointing, and `wllama` adapter for ModelScript.

## Features

- **AssemblyScript WASM Kernels**: Linear-memory BPE tokenizer, GGUF codec, quantizer, GRPO advantage math, sampler, shard packer, memory planner, and CPU fallback.
- **WebGPU Compute**: WGSL kernels and GPU QLoRA training engine for in-browser fine-tuning.
- **RLVR Verifier Bridge**: Connects browser SLM rollouts directly to ModelScript deterministic verifiers.
- **Checkpointing & Interop**: Origin Private File System (OPFS) checkpoints, GGUF/Ollama export, and `wllama` inference adapter.

## Scripts

```bash
pnpm run build      # Compile AssemblyScript WASM + TypeScript
pnpm run test       # Run unit tests
pnpm run typecheck  # Type-check TypeScript sources
```
