# `modelscript-rlvr` — Python-First RLVR SDK for ModelScript

`modelscript-rlvr` is a zero-dependency Python standard-library SDK for Reinforcement Learning with Verifiable Rewards (RLVR) on ModelScript engineering environments (Modelica, SPICE, OpenSCAD/CAD, PowerGrid, and polyglot physics benchmarks).

## 2-Minute Quickstart

### 1. Install the Python SDK

Core SDK (Python >=3.10, **zero third-party dependencies**):

```bash
pip install -e packages/rlvr-py
```

With optional extras (`gym`, `wasm`, `dev`):

```bash
pip install -e "packages/rlvr-py[gym,wasm,dev]"
```

### 2. Start the Hardened RLVR Sandbox Daemon

Launch the unprivileged, read-only container (`node:24-bookworm-slim`, `USER 65534:65534`, `wasmtime` CLI preinstalled) via Docker Compose:

```bash
docker compose -f docker/rlvr/docker-compose.rlvr.yml up
```

For untrusted WASM workloads with gVisor (`runsc`) fail-closed isolation:

```bash
docker compose -f docker/rlvr/docker-compose.rlvr.yml --profile gvisor up rlvr-sandbox-gvisor
```

Verify health from Python or curl:

```bash
curl -fsS http://127.0.0.1:8765/health
```

### 3. Run Async Rollouts & Branching (`AsyncRlvrClient` & `fork()`)

```python
import asyncio
from modelscript_rlvr import AsyncRlvrClient, make

async def main() -> None:
    async with AsyncRlvrClient(endpoint="http://127.0.0.1:8765") as client:
        print(await client.health())
        ep = await client.create_episode("modelscript/modelica-pid-control@1.0.0", seed=42, max_steps=8)
        ep_id = ep["episode_id"]

        # Branch an active episode for tree-search / MCTS / best-of-N exploration
        branch = await client.fork_episode(ep_id)
        branch_id = branch["episode_id"]

        await client.step(branch_id, {"type": "check_diagnostics"})
        await client.delete_episode(branch_id)
        await client.delete_episode(ep_id)

asyncio.run(main())

# Synchronous Gymnasium / ModelScriptRlvrEnv branching with fork():
with make("modelscript/modelica-pid-control@1.0.0", seed=42, endpoint="http://127.0.0.1:8765") as env:
    obs, info = env.reset(seed=42)
    child_env = env.fork()
    obs_c, reward_c, term_c, trunc_c, info_c = child_env.step({"type": "submit"})
    child_env.close()
```

## Trainer & Framework Integrations

### 1. Prime Intellect `verifiers` (`ModelScriptMultiTurnVerifiersEnv`)

`ModelScriptMultiTurnVerifiersEnv` provides an async `verifiers.MultiTurnEnv`-compatible loop combining intermediate gate-level process credit (`process_weight`) and terminal verifier rewards (`terminal_weight`) with OpenAI tool schemas:

```python
import asyncio
from modelscript_rlvr import ModelScriptMultiTurnVerifiersEnv

async def policy(messages, tools, state):
    return {"role": "assistant", "content": "", "tool_calls": [{"type": "function", "function": {"name": "submit", "arguments": "{}"}}]}

async def main() -> None:
    async with ModelScriptMultiTurnVerifiersEnv(
        "modelscript/modelica-pid-control@1.0.0",
        endpoint="http://127.0.0.1:8765",
        max_turns=8,
        process_weight=0.2,
        terminal_weight=0.8,
    ) as env:
        result = await env.rollout(
            prompt="Tune the PID gains to satisfy the settling-time and overshoot STL specs.",
            completion_fn=policy,
            seed=7,
        )
        print(result["reward"], result["passed"], result["turns"])

asyncio.run(main())
```

### 2. `veRL` / `SkyRL` Multi-Turn Agent Loop (`VerlAgentLoopAdapter`)

`VerlAgentLoopAdapter` runs concurrent GRPO/DAPO rollout groups, masks non-assistant observation tokens via `TokenTrajectoryMasker`, and computes `dr_grpo` / `dapo` / `grpo` / `reinforce_pp` advantages with optional DAPO zero-variance group filtering:

````python
import asyncio
from modelscript_rlvr import VerlAgentLoopAdapter

async def main() -> None:
    async with VerlAgentLoopAdapter(
        "modelscript/modelica-pid-control@1.0.0",
        endpoint="http://127.0.0.1:8765",
        group_size=4,
        max_turns=8,
        advantage_variant="dr_grpo",
    ) as adapter:
        batch = await adapter.run_group_rollouts(
            prompts=["Synthesize a stable PID controller."],
            policy_fn=lambda messages, tools, state: {"role": "assistant", "content": "```modelica\n...\n```"},
            seeds=[100],
            filter_zero_variance=True,
        )
        print(batch["advantages"], batch["retained_groups"])

asyncio.run(main())
````

### 3. HuggingFace `TRL` `GRPOTrainer` (`TrlMultiTurnRewardAdapter`)

`TrlMultiTurnRewardAdapter` is a drop-in reward callable for `trl.GRPOTrainer` supporting `apply_patch` unified diffs, `edit_file` tool calls, and fenced Markdown code extraction:

````python
from modelscript_rlvr import TrlMultiTurnRewardAdapter

reward_fn = TrlMultiTurnRewardAdapter(
    "modelscript/modelica-pid-control@1.0.0",
    endpoint="http://127.0.0.1:8765",
    max_concurrency=8,
)
rewards = reward_fn(completions=["```modelica\nmodel Controller ... end Controller;\n```"])
````

### 4. Single-Turn GRPO Batch Verification (`RolloutPool`)

```python
import json
from modelscript_rlvr import RolloutPool

# Auto-starts a local `msx rlvr serve` daemon, or pass endpoint="http://127.0.0.1:8765"
with RolloutPool(workers=8) as pool:
    verdicts = pool.verify_batch([
        {"env_dir": "envs/modelica-stabilize", "seed": 1, "files": {"Controller.mo": code_1}},
        {"env_dir": "envs/modelica-stabilize", "seed": 2, "files": {"Controller.mo": code_2}},
    ])

    rewards = [v.reward for v in verdicts]

    # Export JSONL traces directly loadable in the ModelScript Editor
    with open("rollouts.jsonl", "w", encoding="utf-8") as f:
        for v in verdicts:
            f.write(json.dumps(v.to_trace_dict()) + "\n")
```

### 5. Local Auto-Daemon vs. Unix Domain Socket vs. Remote Cluster

- **Local Auto-Daemon (default)**: Omit `endpoint` and `DaemonManager` automatically starts a persistent `msx rlvr serve` process (resolving `MODELSCRIPT_RLVR_BIN`, `MSX_BIN`, bundled binary, `msx` on `PATH`, or `npx tsx apps/cli/src/main.ts rlvr serve` in dev), waits for `GET /health`, and terminates cleanly on `close()` / `atexit`.
- **Unix Domain Socket (lowest latency on single-node GPU boxes)**:
  ```python
  from modelscript_rlvr import RlvrClient

  with RlvrClient(endpoint="unix:///tmp/msx-rlvr.sock") as client:
      print(client.health())
  ```
- **Remote Cluster**:
  ```python
  from modelscript_rlvr import RolloutPool

  with RolloutPool(endpoint="http://rlvr-workers.internal:8765", workers=16) as pool:
      verdicts = pool.verify_batch(items)
  ```

## CLI Operations: `calibrate`, `export-recipe`, `bench`, and Cluster Launchers

### Benchmark Calibration (`msx rlvr calibrate`)

Evaluate starter vs. reference pass@1 / pass@k and inspect zero-variance task groups across benchmark splits:

```bash
msx rlvr calibrate --split train --limit 20 --json
```

### Training Recipe Export (`msx rlvr export-recipe`)

Generate ready-to-run configs wired to `msx rlvr-serve` for `verl` (YAML), `prime-rl` (TOML), or `trl` (Python):

```bash
msx rlvr export-recipe --format verl --env-id modelscript/modelica-pid-control@1.0.0 --out outputs/verl-rlvr.yaml
msx rlvr export-recipe --format prime-rl --env-id modelscript/modelica-pid-control@1.0.0 --out outputs/prime-rl.toml
msx rlvr export-recipe --format trl --env-id modelscript/modelica-pid-control@1.0.0 --out outputs/train_trl_grpo.py
```

### Throughput Benchmarking & Isolation Checks (`msx rlvr bench` & `isolation-check`)

```bash
# Check worker_thread, wasmtime CLI, and runsc/container isolation readiness
msx rlvr isolation-check

# Measure daemon batch verification throughput and p50/p95/p99 latency
msx rlvr bench --env-id modelscript/modelica-pid-control@1.0.0 --rollouts 40 --concurrency 8 --workers 4 --batch-size 4
```

### Cluster Launchers (`veRL` & `prime-rl`)

End-to-end cluster wrapper scripts run `msx rlvr isolation-check`, launch `msx rlvr-serve`, wait for `/health`, export the training recipe, and start training (supporting `DRY_RUN=1` for preflight validation):

```bash
DRY_RUN=1 ENV_ID="modelscript/modelica-pid-control@1.0.0" bash scripts/rlvr/launch-verl-cluster.sh
DRY_RUN=1 ENV_ID="modelscript/modelica-pid-control@1.0.0" bash scripts/rlvr/launch-prime-rl.sh
```

## Running the Pure-Python GRPO Smoke Trainer

`examples/grpo_smoke_train.py` runs a zero-dependency (no GPU / no PyTorch) GRPO policy-gradient loop over `(Kp, Ki, Kff)` controller gains against `packages/examples/rlvr-buck-controller`, evaluating each group in parallel via `DaemonManager` + `RolloutPool` and exporting the final group trace to `rollouts.jsonl`:

```bash
python3 packages/rlvr-py/examples/grpo_smoke_train.py \
  --steps 6 \
  --group-size 4 \
  --trace-out rollouts.jsonl
```

Inspect `rollouts.jsonl` (each line records the candidate gains, 4-gate STL verdicts, and composite reward) or load the winning `Controller.mo` in the ModelScript Editor to verify it in the **RLVR Sandbox** panel.

## Standalone Wheel Daemon Bundling

To bundle the RLVR daemon into `packages/rlvr-py/modelscript_rlvr/bin/msx-rlvr-daemon.mjs` via `esbuild` (or emit a zero-Node native binary via `bun build --compile` for PyPI platform wheels):

```bash
# Fast CI dry-run check
node packages/rlvr-py/scripts/build_daemon_binary.mjs --dry-run

# Bundle standalone Node 22 ESM daemon
node packages/rlvr-py/scripts/build_daemon_binary.mjs --minify

# Bundle + compile self-contained native binary (requires Bun on PATH)
node packages/rlvr-py/scripts/build_daemon_binary.mjs --minify --compile
```

## Running Tests & Packaging Verification

```bash
python3 -m unittest discover -s packages/rlvr-py/tests -v
node scripts/rlvr/check-packaging.mjs
```
