<div align="center"><b>بِسْمِ اللَّهِ الرَّحْمَٰنِ الرَّحِيمِ</b></div>
<div align="center">In the name of Allah, the Compassionate, the Merciful</div>

# `@modelscript/rlvr-core`

Verifiable RLVR (Reinforcement Learning with Verifiable Rewards) environment runtime, multi-gate engineering rubric evaluator, sandboxed rollout guard, and seeded procedural starter benchmarks for ModelScript.

## Features

- **Public / Hidden Workspace Isolation (`RlvrEnvironment`)**: Agents can inspect and edit only editable `publicFiles`; hidden verification harnesses, keep-out obstacles, and perturbed corners (`hiddenFiles`, `corners`) are merged exclusively inside `submit()` and `verify()`.
- **Deterministic Sandboxed Execution**: Uses `SandboxedRolloutExecutor` to enforce fuel budgets, memory limits, and wall-clock timeouts across diagnostics, public simulation, and final verification.
- **Multi-Gate Declarative Rubrics (`evaluateRubricVerdict`)**: Supports `syntax`, `reward_hacking`, `stl`, `step_response`, `spice_tran`, `spice_op`, `cad_clearance`, `gdt_zonotope`, `powergrid_n1`, and `b2b_equivalence` gates.
- **Structured Trace Logging**: Exports `RlvrTraceJson` via `env.toTraceJson()` for GRPO/RLVR rollout replay in the ModelScript Workbench.
- **Custom Bundle Loader**: Loads directory bundles (`env.json` + `rubric.json` or combined `bundle.json` including Workbench `{ env, rubric }` exports) with relative file resolution and catalog integration.

## Starter Environments

1. `modelscript/modelica-pid-control@1.0.0` (`modelica`) — Tune a Modelica `PidController` block meeting overshoot, settling time, and STL safety specs under hidden step disturbance and parameter corners.
2. `modelscript/spice-buck-converter@1.0.0` (`spice`) — Design switching buck converter duty cycle and LC output filter meeting steady-state `V(OUT)` and ripple constraints across load corners.
3. `modelscript/cad-bracket-clearance@1.0.0` (`scad`) — Synthesize a parametric OpenSCAD mounting bracket clearing hidden keep-out zones with bounded volume and `ConstrainedZonotope` GD&T feasibility.
4. `modelscript/powergrid-n1-redispatch@1.0.0` (`powergrid`) — Compute an N-1 security-constrained generator redispatch satisfying power balance, base thermal limits, and LODF emergency ratings.
5. `modelscript/legacy-b2b-migration@1.0.0` (`modelica`) — Migrate a legacy dynamical system into Modelica verified via C99 SiL compilation and back-to-back trajectory equivalence (`RMSE`/`NMSE`).

## Quickstart

```ts
import { getRlvrEnvSpec, getRlvrReferenceSolution, listRlvrEnvs, RlvrEnvironment } from "@modelscript/rlvr-core";

const catalog = listRlvrEnvs();
const env = new RlvrEnvironment("modelscript/modelica-pid-control@1.0.0", 42);
const solution = getRlvrReferenceSolution("modelscript/modelica-pid-control@1.0.0", 42);

await env.step({ type: "edit_file", path: "Controller.mo", content: solution });
await env.step({ type: "check_diagnostics" });
await env.step({ type: "run_public_sim" });
const finalObs = await env.step({ type: "submit" });

console.log(finalObs.ok, finalObs.reward, finalObs.verdict?.summary);
const trace = env.toTraceJson();
```

## Custom `env.json` + `rubric.json` Bundles

A custom bundle directory can provide:

- `env.json` + `rubric.json` (canonical `RlvrEnvSpec` + `RlvrRubricSpec`, or Workbench `RlvrEnvConfigJson` + `RlvrRubricConfigJson` exported from `RlvrRolloutReplaySection`)
- `bundle.json` (either `{ env, rubric }` or a flat `RlvrEnvSpec`)

If `content` is omitted on entries in `publicFiles` or `hiddenFiles`, relative paths are resolved against the bundle directory on disk:

```json
{
  "schemaVersion": "1.0.0",
  "id": "custom/damped-oscillator@1.0.0",
  "dialect": "modelica",
  "entryFile": "Oscillator.mo",
  "modelName": "DampedOscillator",
  "publicFiles": [{ "path": "Oscillator.mo", "editable": true }],
  "hiddenFiles": [{ "path": "hidden/ReferenceHarness.mo" }]
}
```

Load, register, and execute custom bundles seamlessly alongside the 5 starter environments:

```ts
import {
  clearCustomRlvrEnvs,
  getRlvrEnvSpec,
  listRlvrEnvs,
  loadRlvrEnvBundleFromDir,
  loadRlvrEnvBundlesFromRoot,
  registerCustomRlvrEnv,
  RlvrEnvironment,
} from "@modelscript/rlvr-core";

const spec = loadRlvrEnvBundleFromDir("./envs/damped-oscillator");
registerCustomRlvrEnv(spec);

// Or scan a root directory for `env.json` / `bundle.json` bundles:
for (const found of loadRlvrEnvBundlesFromRoot("./envs")) {
  registerCustomRlvrEnv(found);
}

console.log(listRlvrEnvs().map((e) => e.id));
const seededSpec = getRlvrEnvSpec(spec.id, 123);
const env = new RlvrEnvironment(spec.id, 123);
const verdict = await env.verify();

clearCustomRlvrEnvs();
```

## Package Exports

- `@modelscript/rlvr-core` (`./dist/index.js`)
- `@modelscript/rlvr-core/schema`
- `@modelscript/rlvr-core/catalog`
- `@modelscript/rlvr-core/rubric`
- `@modelscript/rlvr-core/env`
- `@modelscript/rlvr-core/bundle-loader`

## Scripts

```bash
pnpm --filter @modelscript/rlvr-core run build      # Compile TypeScript to dist/
pnpm --filter @modelscript/rlvr-core run test       # Run unit tests
pnpm --filter @modelscript/rlvr-core run lint       # Run ESLint across src/ and tests/
pnpm --filter @modelscript/rlvr-core run typecheck  # Type-check without emitting
```
