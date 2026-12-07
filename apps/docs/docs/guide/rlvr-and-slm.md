---
title: "RLVR, Certified Datasets & Compact Engineering SLMs"
description: "Cross-format verifiable RLVR environments (@modelscript/rlvr-core, modelscript-rlvr), 4-gate certified pre/post-train datasets (msx ml-dataset), and Dynamic-m Relational Zonotope SLMs—for open labs and air-gapped sovereign enclaves."
---

# RLVR, Certified Datasets & Compact Engineering SLMs

ModelScript pairs **Reinforcement Learning with Verifiable Rewards (RLVR)**, **4-gate formally certified dataset compilation**, and **Dynamic-$m$ Relational Zonotope Small Language Models (SLMs)** directly with its clean-room WebAssembly compiler, [{{metrics.cleanroomStdlibs}} built-in standard libraries](/guide/cleanroom-standard-libraries), and [{{metrics.theoryOracles}}-oracle formal verifier](/architecture/theory-coordinator).

---

## 1. Why Single-Simulator RLVR Gets Reward-Hacked—and How ModelScript Solves It

Wrapping a single point-trajectory physics simulator in Python fails on real engineering tasks for two reasons:

1. **Cross-File Blind Spots:** A physical design spans requirements (`.sysml`), tolerances (`.step`), kinematics (`.urdf`), multiphysics dynamics (`.mo` / `.slx`), grids/circuits (`.raw` / `.pscx` / `.cir`), and embedded firmware (`.c`). Optimizing one file in isolation lets an RL policy pass a local simulation while violating geometric clearances, actuator limits, or safety contracts in sibling files.
2. **Nominal-Trajectory Overfitting:** A policy tuned against a single nominal parameter point often hugs safety boundaries and fails under $\pm 10\%$ manufacturing, payload, or thermal uncertainty.

ModelScript closes both loopholes inside every rollout step (`8.2×–22.9×` faster than C-codegen pipelines) by chaining four compiler layers in shared linear memory:

```mermaid
flowchart LR
    A["1. Polyglot WASM GLR<br/>+ 93 Clean-Room Stdlibs"] --> B["2. 64-Bit Merkle CST<br/>+ Bidirectional TGGs"]
    B --> C["3. Nelson-Oppen + CDCL(T)<br/>(22 Domain Theory Oracles)"]
    C --> D["4. Hidden-Corner Zonotopes<br/>& Multi-Gate SARIF Reward"]
```

- **Polyglot WASM GLR + 93 Clean-Room Libraries:** Compiles **{{metrics.languages}} engineering formats** without vendor license dongles, Windows DLLs, or GCC invocations (`0.16–0.19 ms` incremental GLR re-parse at $N=5{,}000$).
- **64-Bit Merkle CSTs + [Triple Graph Grammars](/architecture/tgg) (`tggRule`):** Tracks $O(\log N)$ dirty subtrees per agent edit and maintains typed correspondence hyperedges across `.sysml`, `.step`, `.urdf`, `.mo`, `.raw`, and `.c`.
- **[22-Oracle Nelson-Oppen Coordinator](/architecture/theory-coordinator) (`SemanticTheoryCoordinator`):** Propagates shared interval contractors and deduced equalities across geometry (`ToleranceStackOracle`, `SpatialPhysicsOracle`), physics (`PowerGridTheoryOracle`, `PassivityTheoryOracle`, `CaeContractOracle`), units & ontology (`DimensionalTheoryOracle`, `OntologyTheoryOracle`, `CausalizationTheoryOracle`), and code/trajectory safety (`SafetyTheoryOracle`, `AbstractDomainOracle`). Contradictions emit minimal **multi-file conflict clauses** for dense credit assignment.
- **Hidden-Corner Relational Zonotopes (`Zonotope` + `OctagonDBM`):** Proves safety across _every_ uncertain parameter perturbation in a single set-based pass—avoiding the wrapping-effect false alarms of naive interval arithmetic.

---

## 2. RLVR Environment Runtime (`@modelscript/rlvr-core`)

`packages/rlvr-core/` provides deterministic, reward-hacking-resistant engineering tasks across Modelica, SPICE, OpenSCAD/CAD, SysML v2, URDF, KiCad, EPANET, and PowerGrid domains:

- **Public / Hidden Workspace Isolation (`RlvrEnvironment`)**: Agents inspect and edit only `publicFiles`; hidden verification harnesses, keep-out obstacles, and perturbed operating corners (`hiddenFiles`, `corners`) merge strictly inside `submit()` and `verify()`.
- **Sandboxed Execution (`SandboxedRolloutExecutor`)**: Enforces fuel budgets, linear-memory ceilings, and wall-clock timeouts across diagnostics, public simulation, and final rubric verification.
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

### CLI Verification & Headless Daemon (`msx rlvr` & `msx rlvr-serve`)

```bash
# Start an 8-worker headless HTTP/UDS RLVR evaluation daemon on port 8765
msx rlvr-serve --port 8765 --workers 8 --fail-closed

# Run the headless 4-gate verifier & anti-hack CI gate on an RLVR workspace
msx rlvr verify packages/examples/rlvr-active-filter --write-lock
```

---

## 3. Python RLVR SDK (`modelscript-rlvr`)

`python/rlvr-py/` ships a zero-dependency Python SDK (`>=3.10`) with optional `gymnasium` and `wasmtime` extras (`pip install -e "python/rlvr-py[gym,wasm]"`):

- **`AsyncRlvrClient` / `RlvrClient`**: Async and sync HTTP/UDS clients supporting `create_episode`, `step`, `fork_episode` (for MCTS tree search and best-of-$N$ branching), and `delete_episode`.
- **Gymnasium, veRL, TRL & GRPO Integration**: Standard `make()` environment factory and `RolloutPool` for high-throughput group-relative policy optimization.

---

## 4. Formally Certified Pre-Train & Post-Train Datasets (`msx ml-dataset`)

Raw scraped engineering files often contain syntax errors, mismatched SI/imperial units, or structurally singular equations. `@modelscript/ml` and `msx ml-dataset` treat **dataset construction as a formal compiler pass**:

1. **Four-Gate Formal Certification per Example:**
   - **Gate 1 (`gate1GlrSyntax`):** Zero WASM GLR syntax errors.
   - **Gate 2 (`gate2QudvUnits`):** 7-D SI/QUDV dimensional consistency.
   - **Gate 3 (`gate3SmtFeasibility`):** Satisfiability across applicable Nelson-Oppen domain theory oracles.
   - **Gate 4 (`gate4DaeBalance`):** Hopcroft–Karp variable/equation balance and CAD clearance checks.
2. **Decontamination & Holdout Hygiene:** Exact-hash and near-duplicate hypergraph checks audit training examples against `train`, `val`, and `sealed_test` benchmark splits so leaked problems are quarantined before training.
3. **MLCommons Croissant & Governance Nutrition Labels:** Compiled `dataset-pretrain` and `dataset-posttrain` shards export standardized **MLCommons Croissant** JSON-LD metadata alongside explicit `allowRag`, `allowPretrain`, and `allowPosttrain` permissions and cryptographic signer provenance.

```bash
# Compile multi-format models into m_init-bucketed Relational Zonotope dataset shards
msx ml-dataset compile ./models --out-dir ./shards --shard-size 256 --recipe-name @lab/multiphysics-v1

# Inspect compiled manifests, audit formal gate pass rates, or diff two dataset versions
msx ml-dataset inspect ./shards
msx ml-dataset audit ./shards
msx ml-dataset diff ./shards-v1 ./shards-v2
```

---

## 5. Browser WebGPU & Cluster GPU SLM Training

| Package                   | Path                  | Execution Target & Capabilities                                                                                                                                                                                                                                   |
| :------------------------ | :-------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@modelscript/webgpu-slm` | `packages/webgpu-slm` | Zero-install browser & worker runtime: AssemblyScript WASM kernels (linear-memory BPE tokenizer, GGUF codec, quantizer, GRPO advantage math), WGSL QLoRA post-training, OPFS checkpoints, and `wllama` adapter.                                                   |
| `modelscript-trainer`     | `python/ml-trainer`   | Cluster PyTorch (+ optional Triton CUDA / NumPy fallback) **Dynamic-$m$ Relational Zonotope** training kernels (`ZonotopeTensor`, `DynamicMLoraLinear`, `DynamicMSelfAttention`, `DynamicMSwiGLU`, and `QueryProjectionHead` for DiskANN `/api/v1/memory/query`). |

---

## 6. Two Deployment Tracks: Open University Labs vs. Air-Gapped Enclaves

| Dimension               | Public, University & Open Labs (`AGPL-3.0`)                                                                      | Corporate, Utility, Aerospace & Government Labs ([Air-Gapped Appliance](/guide/air-gapped-appliance))         |
| :---------------------- | :--------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------ |
| **Execution Perimeter** | Browser WebGPU, local workstations, campus Slurm clusters, and **ModelScript Commons** _(entering preview)_      | Zero-egress Docker Compose or restricted Kubernetes (`AIRGAP_ENFORCED=true`, `NetworkPolicy` deny-all)        |
| **Standard Libraries**  | Built-in {{metrics.cleanroomStdlibs}} clean-room WASM libraries (zero commercial CAD/CAE seat licenses required) | Mounted read-only from SHA-256 verified `msx ci airgap-bundle --preset stdlib-core` (`503` fail-closed)       |
| **Pre/Post-Train Data** | Open & crowdsourced Croissant/Zonotope shards + `sealed_test` RLVR suites _(Commons preview)_                    | Internal ITAR, EAR, FERC CEII, NERC CIP, or proprietary vaults compiled via `msx ml-dataset` with tenant RBAC |
| **Audit & Provenance**  | Public SHA-256 checksums, Croissant JSON-LD, and OpenAlex/DOI citations                                          | Offline Ed25519 licensing plus signed **NIST OSCAL**, **SARIF 2.1**, **NERC CIP**, and **FDA 21 CFR Part 11** |
