---
title: "RLVR Environments & Compact Engineering SLMs"
description: "Verifiable RLVR environments (@modelscript/rlvr-core, modelscript-rlvr) and Dynamic-m Relational Zonotope Small Language Model training (@modelscript/webgpu-slm, modelscript-trainer)."
---

# RLVR Environments & Compact Engineering SLMs

ModelScript integrates **Reinforcement Learning with Verifiable Rewards (RLVR)** and **Dynamic-$m$ Relational Zonotope Small Language Models (SLMs)** directly with its deterministic WebAssembly compiler, physical simulators, and formal verifiers.

---

## 1. RLVR Environment Runtime (`@modelscript/rlvr-core`)

`packages/rlvr-core/` provides deterministic, reward-hacking-resistant engineering tasks across Modelica, SPICE, OpenSCAD/CAD, and PowerGrid domains:

- **Public / Hidden Workspace Isolation (`RlvrEnvironment`)**: Agents inspect and edit only `publicFiles`; hidden verification harnesses, keep-out obstacles, and perturbed operating corners (`hiddenFiles`, `corners`) are merged strictly inside `submit()` and `verify()`.
- **Sandboxed Execution (`SandboxedRolloutExecutor`)**: Enforces fuel budgets, memory limits, and wall-clock timeouts across diagnostics, public simulation, and final rubric verification.
- **Multi-Gate Declarative Rubrics (`evaluateRubricVerdict`)**: Evaluates `syntax`, `reward_hacking`, `stl`, `step_response`, `spice_tran`, `spice_op`, `cad_clearance`, `gdt_zonotope`, `powergrid_n1`, and `b2b_equivalence` gates.
- **Starter Environments**:
  - `modelscript/modelica-pid-control@1.0.0` (`modelica`)
  - `modelscript/spice-buck-converter@1.0.0` (`spice`)
  - `modelscript/cad-bracket-clearance@1.0.0` (`scad`)
  - `modelscript/powergrid-n1-redispatch@1.0.0` (`powergrid`)
  - `modelscript/legacy-b2b-migration@1.0.0` (`modelica`)

```ts
import { getRlvrReferenceSolution, RlvrEnvironment } from "@modelscript/rlvr-core";

const env = new RlvrEnvironment("modelscript/modelica-pid-control@1.0.0", 42);
const solution = getRlvrReferenceSolution("modelscript/modelica-pid-control@1.0.0", 42);

await env.step({ type: "edit_file", path: "Controller.mo", content: solution });
await env.step({ type: "check_diagnostics" });
await env.step({ type: "run_public_sim" });
const finalObs = await env.step({ type: "submit" });
```

### CLI Verification & Server (`msx rlvr` & `msx rlvr-serve`)

```bash
# Start the headless HTTP RLVR evaluation daemon on port 8765
msx rlvr-serve --port 8765

# Run the headless 4-gate verifier & anti-hack CI gate on an RLVR workspace
msx rlvr verify packages/examples/rlvr-active-filter
```

---

## 2. Python RLVR SDK (`modelscript-rlvr`)

`packages/rlvr-py/` ships a zero-dependency Python SDK (`>=3.10`) with optional `gymnasium` and `wasmtime` extras (`pip install -e "packages/rlvr-py[gym,wasm]"`):

- **`AsyncRlvrClient` / `RlvrClient`**: Async and sync HTTP/UDS clients supporting `create_episode`, `step`, `fork_episode` (tree search / MCTS / best-of-$N$), and `delete_episode`.
- **Gymnasium & GRPO Integration**: Standard `make()` environment factory and `RolloutPool` for veRL, TRL, and custom GRPO loops.

---

## 3. Browser & GPU SLM Training (`@modelscript/webgpu-slm` & `modelscript-trainer`)

| Package                   | Path                  | Execution Target & Capabilities                                                                                                                                                                                                                              |
| :------------------------ | :-------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@modelscript/webgpu-slm` | `packages/webgpu-slm` | AssemblyScript WASM kernels (linear-memory BPE tokenizer, GGUF codec, quantizer, GRPO advantage math), WGSL QLoRA training, OPFS checkpoints, `wllama` adapter.                                                                                              |
| `modelscript-trainer`     | `packages/ml-trainer` | Tier 2 PyTorch (+ optional Triton CUDA / NumPy fallback) **Dynamic-$m$ Relational Zonotope** training kernels (`ZonotopeTensor`, `DynamicMLoraLinear`, `DynamicMSelfAttention`, `DynamicMSwiGLU`, `QueryProjectionHead` for DiskANN `/api/v1/memory/query`). |

```bash
# Compile a Dynamic-m Relational Zonotope dataset shard and inspect training runs
msx dataset compile ./models --out-dir ./shards
msx train-llm --help
```
