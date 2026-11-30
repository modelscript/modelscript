# Self-Hosted `wllama` WASM Assets

This directory (`apps/web/public/wllama/`) serves the `@wllama/wllama` (`4.0.0`) WebAssembly binary statically at `/wllama/wllama.wasm` for air-gapped / self-hosted browser GGUF inference.

## Installed Assets

- `wllama.wasm` (`/wllama/wllama.wasm`) — copied from `@wllama/wllama/esm/wasm/wllama.wasm`.

`resolveWllamaWasmPaths()` in `@modelscript/webgpu-slm` configures `default: "/wllama/wllama.wasm"` automatically when `createWllamaOrWasmChatEngine({ preferWllama: true, ... })` initializes `Wllama`.

## Built-in WASM-SIMD Fallback (`@modelscript/webgpu-slm`)

If `@wllama/wllama` or `/wllama/wllama.wasm` cannot be loaded in the current environment (or for minimal Nano-SLM checkpoints without full `llama.cpp` vocab requirements), `createWllamaOrWasmChatEngine` transparently falls back to the built-in AssemblyScript WASM-SIMD Nano inference engine (`nano_forward_logits` + `sample_logits` + `bpe_encode` / `bpe_decode`).
