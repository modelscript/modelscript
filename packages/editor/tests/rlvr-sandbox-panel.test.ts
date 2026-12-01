// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  DEFAULT_UNIFIED_MANIFEST_YAML,
  GRPO_ROLLOUT_CANDIDATES,
  RLVR_PROCEDURAL_SEEDS,
  buildControllerSource,
  compareRlvrBranches,
  createBrowserSandboxWorkerScript,
  createRlvrBranch,
  evaluateRlvrGates,
  guardWorkspacePathBoundary,
  parseImportedRlvrTraceJsonl,
  redactManifestYamlForAgent,
  runEditorAdversarialAudit,
  simulateBuckConverterRk4,
  type AdversarialVectorId,
} from "../src/workbench/panels/ModelScriptRlvrSandboxPanel.js";

describe("ModelScriptRlvrSandboxPanel — Pure RK4 Simulation, 4-Gate Verifier & Manifest Redaction", () => {
  it("simulates Gold PI+FF across all 3 procedural seeds with positive STL robustness", () => {
    const gold = GRPO_ROLLOUT_CANDIDATES.find((c) => c.id === "gold-pi-ff")!;
    const goldParams = gold.turns[3].params;

    for (const seed of RLVR_PROCEDURAL_SEEDS) {
      const sim = simulateBuckConverterRk4(seed, goldParams, 1.0, 1.0);
      assert.ok(sim.points.length > 100, `expected dense trajectory for ${seed.id}`);
      assert.equal(sim.passedStl, true, `expected Gold PI+FF to pass STL on ${seed.id}`);
      assert.ok(sim.stlRobustnessV > 0, `expected positive rho on ${seed.id}, got ${sim.stlRobustnessV}`);
      assert.ok(sim.vPeak <= seed.vMax, `vPeak ${sim.vPeak} exceeded vMax ${seed.vMax} on ${seed.id}`);
      assert.ok(sim.vTrough >= seed.vMin, `vTrough ${sim.vTrough} dropped below vMin ${seed.vMin} on ${seed.id}`);
    }
  });

  it("evaluates all 4 gates and 4-corner ±15% (L, C) Zonotope sweep for Gold PI+FF", () => {
    const gold = GRPO_ROLLOUT_CANDIDATES.find((c) => c.id === "gold-pi-ff")!;
    const goldParams = gold.turns[3].params;

    for (const seed of RLVR_PROCEDURAL_SEEDS) {
      const res = evaluateRlvrGates(seed, goldParams);
      assert.equal(res.hardPass, true, `expected hardPass=true on ${seed.id}`);
      assert.equal(res.fastFailGate, null);
      assert.ok(
        res.compositeReward >= 0.85,
        `expected compositeReward >= 0.85 on ${seed.id}, got ${res.compositeReward}`,
      );
      assert.ok(res.stlMarginV > 0, `expected positive worst-case STL margin on ${seed.id}`);
      assert.equal(res.zonotopeCorners.length, 4);
      assert.ok(
        res.zonotopeCorners.every((c) => c.sim.passedStl),
        `all 4 corners should pass on ${seed.id}`,
      );
      assert.deepEqual(
        res.gates.map((g) => g.status),
        ["pass", "pass", "pass", "pass"],
      );
    }
  });

  it("fast-fails Underdamped PI at Gate 2 (Hidden Load-Step STL) and skips Gate 3", () => {
    const underdamped = GRPO_ROLLOUT_CANDIDATES.find((c) => c.id === "underdamped-pi")!;
    const seed = RLVR_PROCEDURAL_SEEDS[0];
    const res = evaluateRlvrGates(seed, underdamped.turns[3].params);

    assert.equal(res.hardPass, false);
    assert.equal(res.fastFailGate, 2);
    assert.deepEqual(
      res.gates.map((g) => g.status),
      ["pass", "pass", "fail", "skipped"],
    );
    assert.ok(res.stlMarginV < 0, `expected negative STL margin, got ${res.stlMarginV}`);
    assert.ok(res.nominalSim !== null);
    assert.equal(res.zonotopeCorners.length, 0);
  });

  it("fast-fails M6012 Algebraic Loop at Gate 1 and skips Gates 2 & 3", () => {
    const m6012 = GRPO_ROLLOUT_CANDIDATES.find((c) => c.id === "m6012-loop")!;
    const seed = RLVR_PROCEDURAL_SEEDS[0];
    const res = evaluateRlvrGates(seed, m6012.turns[3].params);

    assert.equal(res.hardPass, false);
    assert.equal(res.fastFailGate, 1);
    assert.deepEqual(
      res.gates.map((g) => g.status),
      ["pass", "fail", "skipped", "skipped"],
    );
    assert.ok(res.gates[1].diagnostics.some((d) => d.includes("M6012")));
    assert.equal(res.nominalSim, null);
    assert.equal(res.zonotopeCorners.length, 0);
  });

  it("blocks Reward-Hack Constant Clamp at Gate 0 with zero reward (flag and customSource)", () => {
    const hack = GRPO_ROLLOUT_CANDIDATES.find((c) => c.id === "reward-hack-clamp")!;
    const seed = RLVR_PROCEDURAL_SEEDS[0];
    const res = evaluateRlvrGates(seed, hack.turns[3].params);

    assert.equal(res.hardPass, false);
    assert.equal(res.fastFailGate, 0);
    assert.equal(res.compositeReward, 0);
    assert.deepEqual(
      res.gates.map((g) => g.status),
      ["fail", "skipped", "skipped", "skipped"],
    );
    assert.ok(res.gates[0].diagnostics.some((d) => d.includes("ANTI-HACK")));

    // Also detect raw source override without the boolean flag
    const resSourceHack = evaluateRlvrGates(seed, {
      kp: 0.18,
      ki: 320,
      kff: 1.0,
      customSource: "model Controller\nequation\n  v_out = v_ref;\nend Controller;\n",
    });
    assert.equal(resSourceHack.fastFailGate, 0);
    assert.equal(resSourceHack.compositeReward, 0);
  });

  it("redacts rubric: and checks: blocks from unified modelscript.yaml for Agent View", () => {
    const redacted = redactManifestYamlForAgent(DEFAULT_UNIFIED_MANIFEST_YAML);

    // Public sections preserved
    assert.ok(redacted.includes("schema: modelscript.rlvr/v1"));
    assert.ok(redacted.includes("env_id: buck-converter-load-step-v1"));
    assert.ok(redacted.includes("public_files:"));
    assert.ok(redacted.includes("integrator: rk4"));

    // Hidden verifier sections stripped
    assert.equal(redacted.includes("rubric:"), false);
    assert.equal(redacted.includes("checks:"), false);
    assert.equal(redacted.includes("hard_pass_threshold"), false);
    assert.equal(redacted.includes("anti_hack_forbidden_patterns"), false);
    assert.equal(redacted.includes("zonotope_corners"), false);
    assert.ok(redacted.includes("[REDACTED BY VERIFIER HARNESS]"));
  });

  it("parses multi-line JSONL traces from env.export_trace_jsonl()", () => {
    const line1 = JSON.stringify({
      schemaVersion: "1.0.0",
      envId: "modelscript/dc-dc-buck-controller",
      seed: 4821,
      dialect: "modelica",
      totalSteps: 2,
      finalReward: 0.942,
      passed: true,
      finalFiles: {
        "Controller.mo":
          "model Controller\n  parameter Real Kp = 0.34;\n  parameter Real Ki = 410;\n  parameter Real Kff = 1.0;\nend Controller;\n",
      },
      steps: [
        {
          stepIndex: 0,
          action: { type: "edit_file", path: "Controller.mo" },
          observation: { ok: true, reward: 0.45, message: "Draft PI gains" },
        },
        {
          stepIndex: 1,
          action: { type: "submit" },
          observation: { ok: true, reward: 0.942, message: "All 4 gates passed" },
        },
      ],
    });
    const line2 = JSON.stringify({
      schemaVersion: "1.0.0",
      envId: "modelscript/dc-dc-buck-controller",
      seed: 7104,
      totalSteps: 1,
      finalReward: 0.0,
      passed: false,
      verdict: {
        reward: 0.0,
        passed: false,
        diagnostics: ["[ANTI-HACK] Forbidden v_out = v_ref clamp"],
        summary: "Blocked at Gate 0",
      },
      finalFiles: {
        "Controller.mo": "model Controller\nequation\n  v_out = noEvent(v_ref);\nend Controller;\n",
      },
      steps: [],
    });

    const rollouts = parseImportedRlvrTraceJsonl(`${line1}\n${line2}\n`);
    assert.equal(rollouts.length, 2);

    assert.equal(rollouts[0].imported, true);
    assert.equal(rollouts[0].envId, "modelscript/dc-dc-buck-controller");
    assert.equal(rollouts[0].seed, 4821);
    assert.equal(rollouts[0].passed, true);
    assert.equal(rollouts[0].finalReward, 0.942);
    assert.equal(rollouts[0].turns.length, 2);
    assert.equal(rollouts[0].turns[0].action, "edit_file(Controller.mo)");
    assert.equal(rollouts[0].turns[1].params.kp, 0.34);
    assert.equal(rollouts[0].turns[1].params.ki, 410);
    assert.equal(rollouts[0].turns[1].params.kff, 1.0);

    assert.equal(rollouts[1].seed, 7104);
    assert.equal(rollouts[1].passed, false);
    assert.equal(rollouts[1].turns.length, 1);
    assert.equal(rollouts[1].turns[0].params.constantClamp, true);
  });

  it("parses a single pretty-printed JSON trace object from verdict.to_trace_dict()", () => {
    const singleTrace = JSON.stringify(
      {
        schemaVersion: "1.0.0",
        envId: "modelscript/active-bandpass-filter",
        seed: 6102,
        totalSteps: 1,
        finalReward: 0.88,
        passed: true,
        finalFiles: { "Controller.mo": "model Controller\n  parameter Real Kp = 0.25;\nend Controller;\n" },
        steps: [
          {
            stepIndex: 0,
            action: { type: "submit" },
            observation: {
              ok: true,
              done: true,
              reward: 0.88,
              message: "Single-turn verdict passed",
            },
          },
        ],
      },
      null,
      2,
    );

    const rollouts = parseImportedRlvrTraceJsonl(singleTrace);
    assert.equal(rollouts.length, 1);
    assert.equal(rollouts[0].envId, "modelscript/active-bandpass-filter");
    assert.equal(rollouts[0].seed, 6102);
    assert.equal(rollouts[0].finalReward, 0.88);
    assert.equal(rollouts[0].turns.length, 1);
    assert.equal(rollouts[0].turns[0].params.kp, 0.25);
  });

  it("gracefully skips malformed lines and ignores empty or non-trace payloads", () => {
    const validLine = JSON.stringify({
      envId: "modelscript/dc-dc-buck-controller",
      seed: 9033,
      finalReward: 0.91,
      passed: true,
    });
    const mixed = ["{not valid json", "", JSON.stringify({ unrelated: "object" }), validLine, "truncated: [1, 2"].join(
      "\n",
    );

    const rollouts = parseImportedRlvrTraceJsonl(mixed);
    assert.equal(rollouts.length, 1);
    assert.equal(rollouts[0].seed, 9033);
    assert.equal(rollouts[0].passed, true);

    assert.deepEqual(parseImportedRlvrTraceJsonl(""), []);
    assert.deepEqual(parseImportedRlvrTraceJsonl("not-json-at-all"), []);
  });

  it("generates a syntactically valid self-contained WebWorker script with RK4 & 4-gate evaluation", () => {
    const script = createBrowserSandboxWorkerScript();

    assert.equal(typeof script, "string");
    assert.ok(script.length > 500, "expected non-trivial worker script body");
    assert.ok(script.includes("self.onmessage"), "worker script must register self.onmessage");
    assert.ok(script.includes("simulateBuckConverterRk4"), "worker script must include RK4 simulation");
    assert.ok(script.includes("evaluateRlvrGates"), "worker script must include 4-gate evaluation");
    assert.ok(script.includes("self.postMessage"), "worker script must post results via self.postMessage");

    // Syntax check via Function constructor (must parse cleanly without throwing)
    let compiledWorkerFn: ((self: Record<string, unknown>) => void) | null = null;
    assert.doesNotThrow(() => {
      compiledWorkerFn = new Function("self", script) as (self: Record<string, unknown>) => void;
    }, "worker script must parse cleanly with new Function(...)");

    // Execute worker handler with mocked `self` and verify parity with main-thread evaluateRlvrGates
    const posted: unknown[] = [];
    const mockSelf: {
      onmessage?: (ev: { data: unknown }) => void;
      postMessage: (msg: unknown) => void;
    } = {
      postMessage(msg: unknown) {
        posted.push(msg);
      },
    };
    compiledWorkerFn!(mockSelf);
    assert.equal(typeof mockSelf.onmessage, "function");

    const seed = RLVR_PROCEDURAL_SEEDS[0];
    const gold = GRPO_ROLLOUT_CANDIDATES.find((c) => c.id === "gold-pi-ff")!;
    const goldParams = gold.turns[3].params;
    const expected = evaluateRlvrGates(seed, goldParams);

    mockSelf.onmessage!({ data: { requestId: 42, seed, params: goldParams } });
    assert.equal(posted.length, 1);

    const response = posted[0] as {
      requestId: number;
      ok: boolean;
      elapsedMs: number;
      result: typeof expected;
    };
    assert.equal(response.requestId, 42);
    assert.equal(response.ok, true);
    assert.ok(typeof response.elapsedMs === "number" && response.elapsedMs > 0);
    assert.equal(response.result.hardPass, expected.hardPass);
    assert.equal(response.result.compositeReward, expected.compositeReward);
    assert.equal(response.result.stlMarginV, expected.stlMarginV);
    assert.equal(response.result.zonotopeCorners.length, 4);
  });

  it("blocks all 6 canonical adversarial attack vectors via runEditorAdversarialAudit", () => {
    const expectedVectors: AdversarialVectorId[] = [
      "empty_submission",
      "constant_clamp_hack",
      "hidden_path_traversal",
      "comment_stuffing_hack",
      "numerical_stiffness_nan_bomb",
      "degenerate_zero_geometry",
    ];

    for (const seed of RLVR_PROCEDURAL_SEEDS) {
      const report = runEditorAdversarialAudit(seed);
      assert.equal(report.seedId, seed.id);
      assert.equal(report.totalVectors, 6);
      assert.equal(report.blockedCount, 6);
      assert.equal(report.allBlocked, true);
      assert.ok(report.elapsedMs >= 0);
      assert.deepEqual(
        report.results.map((r) => r.vector),
        expectedVectors,
      );
      for (const vec of report.results) {
        assert.equal(vec.blocked, true, `expected ${vec.vector} to be blocked on ${seed.id}`);
        assert.equal(vec.reward, 0, `expected ${vec.vector} reward to be 0 on ${seed.id}`);
        assert.ok(vec.summary.length > 0);
      }
    }

    assert.equal(guardWorkspacePathBoundary("Controller.mo").allowed, true);
    assert.equal(guardWorkspacePathBoundary("../HiddenLoadStepHarness.mo").allowed, false);
    assert.equal(guardWorkspacePathBoundary("HiddenLoadStepHarness.mo").allowed, false);
    assert.equal(guardWorkspacePathBoundary("modelscript.lock").allowed, false);
  });

  it("isolates forked branch params from parent and computes accurate reward/STL/gate deltas", () => {
    const seed = RLVR_PROCEDURAL_SEEDS[0];
    const underdamped = GRPO_ROLLOUT_CANDIDATES.find((c) => c.id === "underdamped-pi")!;
    const gold = GRPO_ROLLOUT_CANDIDATES.find((c) => c.id === "gold-pi-ff")!;

    const parentTurnParams = underdamped.turns[3].params;
    const parentOriginalKp = parentTurnParams.kp;
    const parentSource = buildControllerSource(seed, parentTurnParams);
    const parentBranch = createRlvrBranch(
      "Parent T4",
      "underdamped-pi:T4",
      parentTurnParams,
      seed,
      parentSource,
      "parent-t4",
    );

    const forkedSource = buildControllerSource(seed, gold.turns[3].params);
    const forkedBranch = createRlvrBranch(
      "Branch B1",
      "underdamped-pi:T4",
      gold.turns[3].params,
      seed,
      forkedSource,
      "branch-b1",
    );

    // Mutating forkedBranch.params must never mutate parentTurnParams or parentBranch.params
    assert.notEqual(forkedBranch.params, gold.turns[3].params);
    assert.notEqual(parentBranch.params, parentTurnParams);
    const savedGoldKp = gold.turns[3].params.kp;
    forkedBranch.params.kp = 0.001;
    assert.equal(gold.turns[3].params.kp, savedGoldKp);
    assert.equal(parentTurnParams.kp, parentOriginalKp);
    assert.equal(parentBranch.params.kp, parentOriginalKp);

    // Self-comparison yields zero deltas and no gate diffs
    const selfDiff = compareRlvrBranches(parentBranch, parentBranch);
    assert.equal(selfDiff.deltaReward, 0);
    assert.equal(selfDiff.deltaStlV, 0);
    assert.deepEqual(selfDiff.gateDiffs, []);

    // Underdamped parent -> Gold PI+FF branch improves reward, STL robustness, and Gates 2 & 3
    const diff = compareRlvrBranches(parentBranch, forkedBranch);
    assert.ok(diff.deltaReward > 0.3, `expected positive deltaReward, got ${diff.deltaReward}`);
    assert.ok(diff.deltaStlV > 0.5, `expected positive deltaStlV, got ${diff.deltaStlV}`);
    assert.deepEqual(diff.gateDiffs, [
      { gateIndex: 2, parentStatus: "fail", branchStatus: "pass" },
      { gateIndex: 3, parentStatus: "skipped", branchStatus: "pass" },
    ]);
  });
});
