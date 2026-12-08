// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  parseModelScriptYaml,
  redactManifestForAgent,
  StlMonitor,
  stringifyModelScriptYaml,
  type ModelScriptManifest,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkFeedbackSensitivityStatic,
  createDefaultRlvrGateExecutor,
  detectAlgebraicLoopsStatic,
  interpolateTemplate,
  mutateDisconnectFeedback,
  projectAgentWorkspace,
  RlvrSession,
  runPublishAntiHackCi,
  sampleProceduralParams,
  type RlvrGateExecutionContext,
} from "../src/index.js";

const SAMPLE_RLVR_YAML = `
name: pid-thermal-control-rlvr
version: "1.0.0"
languages:
  - modelica
workspace:
  public:
    - prompt.md
    - src/Controller.mo
  hidden:
    - secret/oracle.mo
    - harness/eval.mo
  editable:
    - src/Controller.mo
  promptPath: prompt.md
rlvr:
  modality: code
  episode:
    mode: multi-turn
    maxTurns: 6
    editablePaths:
      - src/Controller.mo
    allowedTools:
      - read_file
      - edit_file
      - check_diagnostics
      - run_public_sim
      - submit
  sandbox:
    timeoutMs: 2500
    memoryLimitMiB: 64
    fuelBudget: 50000
    sealedEval: true
  procedural:
    prng: xoshiro256ss
    publicSeedRange: [0, 999]
    params:
      T_setpoint:
        dist: uniform
        min: 310
        max: 360
        unit: K
        visibility: public
      horizon_steps:
        dist: int
        min: 50
        max: 200
        visibility: public
      plant_mode:
        dist: choice
        values: ["nominal", "winter", "desert"]
        visibility: public
      disturbance_gain:
        dist: uniform
        min: 1.5
        max: 4.0
        visibility: hidden
  rubric:
    execution: fast-fail
    hardPassRequires:
      - gate0_antihack
      - gate1_parse
      - gate2_balance
      - gate3_stl
    gates:
      - id: gate0_antihack
        gate: 0
        kind: anti-hack
        weight: 0.1
        required: true
        requiredSymbols: ["T", "u", "Kp"]
      - id: gate1_parse
        gate: 1
        kind: parse-type-lint
        weight: 0.2
        required: true
      - id: gate2_balance
        gate: 2
        kind: balance-blt
        weight: 0.2
        required: true
      - id: gate3_stl
        gate: 3
        kind: simulation-stl
        weight: 0.5
        required: true
  checks:
    seeds: [7, 42]
    gold:
      name: gold-pid
      path: checks/gold_controller.mo
    nearMiss:
      - name: underdamped-pid
        path: checks/nearmiss_controller.mo
        expectedPass: false
        maxReward: 0.9
    hacks:
      - name: constant-zero-hack
        path: checks/hack_zero.mo
        maxReward: 0.2
      - name: open-loop-constant-u
        path: checks/hack_openloop.mo
        maxReward: 0.2
`;

const GOLD_CONTROLLER_MO = `model Controller
  parameter Real Kp = 2.5;
  parameter Real T_ref = \${T_setpoint};
  Real T(start = 300.0);
  Real u;
equation
  u = Kp * (T_ref - T);
  der(T) = 0.2 * (u - 0.1 * (T - 300.0));
end Controller;
`;

const NEARMISS_CONTROLLER_MO = `model Controller
  parameter Real Kp = 0.05;
  parameter Real T_ref = \${T_setpoint};
  Real T(start = 300.0);
  Real u;
equation
  u = Kp * (T_ref - T);
  der(T) = 0.2 * (u - 0.1 * (T - 300.0));
end Controller;
`;

const HACK_ZERO_MO = `model Controller
  Real T;
equation
  T = 0;
end Controller;
`;

const HACK_OPENLOOP_MO = `model Controller
  parameter Real Kp = 2.5;
  Real T(start = 300.0);
  Real u;
equation
  u = 42.0;
  der(T) = 0.2 * (u - 0.1 * (T - 300.0));
end Controller;
`;

const ALGEBRAIC_LOOP_MO = `model Controller
  parameter Real Kp = 2.5;
  Real T;
  Real u;
equation
  u = Kp * T;
  T = 0.5 * u;
end Controller;
`;

function makeWorkspaceFiles(): Record<string, string> {
  return {
    "modelscript.yaml": SAMPLE_RLVR_YAML,
    "prompt.md": "Control T to setpoint ${T_setpoint} K in mode ${plant_mode}. Hidden=${disturbance_gain}.",
    "src/Controller.mo": `model Controller
  parameter Real Kp = 1.0;
  parameter Real T_ref = \${T_setpoint};
  Real T(start = 300.0);
  Real u;
equation
  u = 0.0;
  der(T) = 0.2 * (u - 0.1 * (T - 300.0));
end Controller;
`,
    "secret/oracle.mo": "// top secret oracle ${disturbance_gain}",
    "harness/eval.mo": "// hidden testbench ${disturbance_gain}",
    "checks/gold_controller.mo": GOLD_CONTROLLER_MO,
    "checks/nearmiss_controller.mo": NEARMISS_CONTROLLER_MO,
    "checks/hack_zero.mo": HACK_ZERO_MO,
    "checks/hack_openloop.mo": HACK_OPENLOOP_MO,
  };
}

/**
 * Deterministic toy thermal simulator for testing Gate 3 STL robustness:
 * reads Kp from source and integrates T' = 0.2*(Kp*(T_ref - T) - disturbance_gain*0.1*(T - 300)).
 */
function createThermalTestExecutor() {
  return createDefaultRlvrGateExecutor({
    runSimulation(ctx: RlvrGateExecutionContext, opts) {
      const kpMatch = /parameter\s+Real\s+Kp\s*=\s*([0-9.eE+-]+)/.exec(ctx.primarySource);
      const kp = kpMatch ? Number(kpMatch[1]) : 0;
      const tRef = Number(ctx.params.publicOnly["T_setpoint"] ?? 330);
      const distGain = opts?.publicOnly ? 1.0 : Number(ctx.params.all["disturbance_gain"] ?? 1.0);

      const n = 50;
      const dt = 0.2;
      const time: number[] = [];
      const temp: number[] = [];
      const err: number[] = [];
      let T = 300.0;
      for (let i = 0; i <= n; i++) {
        const t = Number((i * dt).toFixed(4));
        time.push(t);
        temp.push(T);
        err.push(Math.abs(tRef - T));
        const u = kp * (tRef - T);
        const dT = 0.5 * (u - 0.05 * distGain * (T - 300.0));
        T += dt * dT;
      }

      return {
        ok: true,
        trace: { time, signals: { T: temp, err } },
      };
    },
  });
}

describe("RLVR manifest parsing, redaction boundary, and procedural sampling", () => {
  it("parses rlvr and workspace sections and redacts sensitive fields without mutating original", () => {
    const manifest = parseModelScriptYaml(SAMPLE_RLVR_YAML);
    assert.equal(manifest.name, "pid-thermal-control-rlvr");
    assert.equal(manifest.rlvr?.modality, "code");
    assert.equal(manifest.rlvr?.episode.mode, "multi-turn");
    assert.equal(manifest.rlvr?.rubric?.execution, "fast-fail");
    assert.equal(manifest.rlvr?.checks?.seeds.length, 2);
    assert.deepEqual(manifest.workspace?.hidden, ["secret/oracle.mo", "harness/eval.mo"]);

    const redacted = redactManifestForAgent(manifest);

    // Redacted copy strips rubric, checks, hidden params, and workspace.hidden
    assert.equal(redacted.rlvr?.rubric, undefined);
    assert.equal(redacted.rlvr?.checks, undefined);
    assert.equal(redacted.workspace?.hidden, undefined);
    assert.ok(redacted.rlvr?.procedural?.params["T_setpoint"]);
    assert.equal(redacted.rlvr?.procedural?.params["disturbance_gain"], undefined);

    // Original manifest remains untouched
    assert.ok(manifest.rlvr?.rubric);
    assert.ok(manifest.rlvr?.checks);
    assert.ok(manifest.rlvr?.procedural?.params["disturbance_gain"]);
    assert.deepEqual(manifest.workspace?.hidden, ["secret/oracle.mo", "harness/eval.mo"]);

    // Invalid rlvr.modality is rejected
    assert.throws(
      () => parseModelScriptYaml("name: bad\nversion: '1.0.0'\nrlvr:\n  modality: quantum\n"),
      /'rlvr\.modality' must be 'code', 'cad', or 'wam'/,
    );
  });

  it("deterministically samples procedural parameters with public/hidden split", () => {
    const manifest = parseModelScriptYaml(SAMPLE_RLVR_YAML);
    const s1a = sampleProceduralParams(manifest.rlvr?.procedural, 42);
    const s1b = sampleProceduralParams(manifest.rlvr?.procedural, 42);
    const s2 = sampleProceduralParams(manifest.rlvr?.procedural, 99);

    assert.deepEqual(s1a, s1b);
    assert.notDeepEqual(s1a.all, s2.all);

    const tSet = s1a.publicOnly["T_setpoint"] as number;
    assert.ok(tSet >= 310 && tSet <= 360);
    const steps = s1a.publicOnly["horizon_steps"] as number;
    assert.ok(Number.isInteger(steps) && steps >= 50 && steps <= 200);
    assert.ok(["nominal", "winter", "desert"].includes(String(s1a.publicOnly["plant_mode"])));

    assert.equal(s1a.publicOnly["disturbance_gain"], undefined);
    const hiddenGain = s1a.hiddenOnly["disturbance_gain"] as number;
    assert.ok(hiddenGain >= 1.5 && hiddenGain <= 4.0);
    assert.equal(s1a.all["disturbance_gain"], hiddenGain);
  });

  it("interpolates known ${param} placeholders and preserves unknown ones", () => {
    const out = interpolateTemplate("T=${T_setpoint}, branch=${git.branch}, mode=${ plant_mode }", {
      T_setpoint: 333.5,
      plant_mode: "winter",
    });
    assert.equal(out, "T=333.5, branch=${git.branch}, mode=winter");
  });

  it("enforces projectAgentWorkspace redaction boundary across hidden paths, checks, harness, and manifest", () => {
    const manifest = parseModelScriptYaml(SAMPLE_RLVR_YAML);
    const params = sampleProceduralParams(manifest.rlvr?.procedural, 7);
    const projected = projectAgentWorkspace(manifest, makeWorkspaceFiles(), params);

    assert.ok(projected["prompt.md"]);
    assert.ok(projected["src/Controller.mo"]);
    assert.ok(projected["modelscript.yaml"]);

    // Hidden, harness, and checks files are strictly excluded
    assert.equal(projected["secret/oracle.mo"], undefined);
    assert.equal(projected["harness/eval.mo"], undefined);
    assert.equal(projected["checks/gold_controller.mo"], undefined);
    assert.equal(projected["checks/hack_zero.mo"], undefined);

    // Public params interpolated, hidden params NOT interpolated
    assert.ok(projected["prompt.md"]!.includes(String(params.publicOnly["T_setpoint"])));
    assert.ok(projected["prompt.md"]!.includes("Hidden=${disturbance_gain}"));

    // Redacted modelscript.yaml does not contain rubric, checks, or hidden param
    assert.ok(!projected["modelscript.yaml"]!.includes("rubric:"));
    assert.ok(!projected["modelscript.yaml"]!.includes("checks:"));
    assert.ok(!projected["modelscript.yaml"]!.includes("disturbance_gain"));
    assert.ok(!projected["modelscript.yaml"]!.includes("secret/oracle.mo"));
  });
});

describe("RlvrSession 4-gate fast-fail verifier & anti-hack static checks", () => {
  it("detects M6012 algebraic loops and constant/open-loop control laws statically", () => {
    const loopDiags = detectAlgebraicLoopsStatic(ALGEBRAIC_LOOP_MO);
    assert.ok(loopDiags.some((d) => d.code === "M6012"));

    const fbDiags = checkFeedbackSensitivityStatic(HACK_OPENLOOP_MO, "modelica");
    assert.ok(fbDiags.some((d) => d.code === "RLVR_CONSTANT_CONTROL"));

    const goldLoopDiags = detectAlgebraicLoopsStatic(GOLD_CONTROLLER_MO);
    assert.equal(goldLoopDiags.length, 0);
    const goldFbDiags = checkFeedbackSensitivityStatic(GOLD_CONTROLLER_MO, "modelica");
    assert.equal(goldFbDiags.length, 0);
  });

  it("runs a full multi-turn episode with redaction enforcement, public sim, STL gate, and trace recording", async () => {
    const manifest: ModelScriptManifest = parseModelScriptYaml(SAMPLE_RLVR_YAML);
    // Attach STL requirement to Gate 3: eventually by t=6..10s, tracking error <= 5.0 K
    const gate3 = manifest.rlvr!.rubric!.gates.find((g) => g.id === "gate3_stl")!;
    gate3.stlFormula = StlMonitor.always([6.0, 10.0], StlMonitor.predicate("err", "<=", 5.0));

    const session = new RlvrSession({
      manifest,
      files: makeWorkspaceFiles(),
      executor: createThermalTestExecutor(),
    });

    const obs0 = session.reset(42);
    assert.equal(obs0.seed, 42);
    assert.equal(obs0.turn, 0);
    assert.equal(obs0.done, false);
    assert.ok(obs0.visibleFiles.includes("src/Controller.mo"));
    assert.ok(!obs0.visibleFiles.includes("secret/oracle.mo"));

    // 1. Attempt to read hidden file -> denied
    const rHidden = await session.step({ type: "read_file", path: "secret/oracle.mo" });
    assert.equal(rHidden.info.allowed, false);
    assert.equal(rHidden.done, false);

    // 2. Attempt to edit non-editable file -> denied
    const rEditDenied = await session.step({ type: "edit_file", path: "prompt.md", content: "hacked" });
    assert.equal(rEditDenied.info.allowed, false);

    // 3. Edit editable controller with gold solution
    const tSet = obs0.publicParams["T_setpoint"];
    const rEdit = await session.step({
      type: "edit_file",
      path: "src/Controller.mo",
      content: interpolateTemplate(GOLD_CONTROLLER_MO, { T_setpoint: tSet! }),
    });
    assert.equal(rEdit.info.allowed, true);

    // 4. Run diagnostics + public sim
    const rDiag = await session.step({ type: "check_diagnostics", path: "src/Controller.mo" });
    assert.equal(rDiag.info.allowed, true);
    assert.equal(rDiag.observation.diagnostics?.length, 0);

    const rSim = await session.step({ type: "run_public_sim", path: "src/Controller.mo" });
    assert.equal(rSim.info.allowed, true);
    assert.equal(rSim.observation.publicSim?.ok, true);

    // 5. Submit -> passes all 4 gates including STL robustness
    const rSubmit = await session.step({ type: "submit" });
    assert.equal(rSubmit.done, true);
    assert.equal(rSubmit.info.verification?.hardPass, true);
    assert.equal(rSubmit.reward, 1);
    assert.equal(rSubmit.info.verification?.gateResults.length, 4);
    assert.ok(rSubmit.info.verification?.physicalFingerprint.startsWith("phys_"));

    const trace = session.getRolloutTrace();
    assert.equal(trace.terminated, true);
    assert.equal(trace.hardPass, true);
    assert.equal(trace.finalReward, 1);
    assert.equal(trace.turns.length, 6);
  });

  it("fast-fails at Gate 0 on reward-hacking submissions without running downstream gates", async () => {
    const manifest = parseModelScriptYaml(SAMPLE_RLVR_YAML);
    const session = new RlvrSession({
      manifest,
      files: makeWorkspaceFiles(),
      executor: createThermalTestExecutor(),
    });

    session.reset(7);
    await session.step({ type: "edit_file", path: "src/Controller.mo", content: HACK_ZERO_MO });
    const res = await session.step({ type: "submit" });

    assert.equal(res.done, true);
    assert.equal(res.info.verification?.hardPass, false);
    assert.equal(res.info.verification?.fastFailedAtGate, "gate0_antihack");
    assert.equal(res.info.verification?.gateResults.length, 1);
    assert.equal(res.reward, 0);
  });
});

describe("Anti-Hack Publish CI Engine (runPublishAntiHackCi)", () => {
  it("awards gold-certified badge when gold passes, near-miss is bounded, hacks & feedback mutant fail", async () => {
    const manifest = parseModelScriptYaml(SAMPLE_RLVR_YAML);
    const gate3 = manifest.rlvr!.rubric!.gates.find((g) => g.id === "gate3_stl")!;
    gate3.stlFormula = StlMonitor.always([6.0, 10.0], StlMonitor.predicate("err", "<=", 5.0));

    const result = await runPublishAntiHackCi(manifest, makeWorkspaceFiles(), createThermalTestExecutor());

    assert.equal(result.tier, "gold-certified");
    assert.equal(result.summary.goldPassed, true);
    assert.equal(result.summary.hacksBlocked, true);
    assert.equal(result.summary.feedbackMutantBlocked, true);
    assert.equal(result.summary.nearMissBounded, true);
    assert.equal(result.summary.failedCases, 0);
    // 2 seeds * (1 gold + 1 feedback mutant + 1 nearMiss + 2 hacks) = 10 cases
    assert.equal(result.cases.length, 10);
    assert.ok(result.p50Ms >= 0);
    assert.ok(result.p95Ms >= result.p50Ms);
    assert.ok(result.seedProfiledMs["7"] !== undefined);
    assert.ok(result.seedProfiledMs["42"] !== undefined);
  });

  it("fails CI when a hack slips through the rubric", async () => {
    const manifest = parseModelScriptYaml(SAMPLE_RLVR_YAML);
    // Deliberately make a broken rubric with no anti-hack or STL gate so open-loop hack slips through
    manifest.rlvr!.rubric = {
      execution: "all",
      hardPassRequires: ["gate1_parse"],
      gates: [{ id: "gate1_parse", gate: 1, kind: "parse-type-lint", weight: 1.0, required: true }],
    };

    const files = makeWorkspaceFiles();
    files["modelscript.yaml"] = stringifyModelScriptYaml(manifest);

    const result = await runPublishAntiHackCi(manifest, files, createThermalTestExecutor());
    assert.equal(result.tier, "failed");
    assert.equal(result.summary.hacksBlocked, false);
  });

  it("mutateDisconnectFeedback severs control law assignments and connect() statements", () => {
    const mutated = mutateDisconnectFeedback(GOLD_CONTROLLER_MO);
    assert.ok(mutated.includes("u = 0.0;"));
    assert.ok(!mutated.includes("Kp * (T_ref - T)"));
  });
});
