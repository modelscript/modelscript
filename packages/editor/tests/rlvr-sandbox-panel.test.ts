// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildVerdictPayload,
  computeVariableStats,
  evaluateActiveModelVerification,
  evaluateMetricCheck,
  extractSimulationSeries,
  parseChecksJson,
  serializeChecksJson,
  type RlvrMetricCheck,
  type RlvrSimulationSeries,
} from "../src/workbench/panels/ModelScriptRlvrSandboxPanel.js";

const SAMPLE_SERIES: RlvrSimulationSeries = {
  time: [0, 0.2, 0.4, 0.6, 0.8, 1.0],
  variables: ["arm.phi", "arm.w"],
  series: {
    "arm.phi": [0.0, 0.4, 0.9, 1.05, 1.01, 1.0],
    "arm.w": [0.0, 1.8, 1.2, 0.2, -0.05, 0.0],
  },
};

describe("ModelScriptRlvrSandboxPanel — Active Model 4-Gate Verifier", () => {
  it("extracts unified simulation series from both localSimulationData rows and SimulateResult arrays", () => {
    const fromRows = extractSimulationSeries([
      { time: 0, "x.v": 1.5, label: "ignore" },
      { time: 0.5, "x.v": 2.5, label: "ignore" },
    ]);
    assert.ok(fromRows);
    assert.deepEqual(fromRows.time, [0, 0.5]);
    assert.deepEqual(fromRows.series["x.v"], [1.5, 2.5]);

    const fromArrays = extractSimulationSeries(null, {
      t: [0, 0.1, 0.2],
      states: ["time", "q", "qd"],
      y: [
        [0, 0.0, 1.0],
        [0.1, 0.1, 0.9],
        [0.2, 0.19, 0.8],
      ],
    });
    assert.ok(fromArrays);
    assert.deepEqual(fromArrays.time, [0, 0.1, 0.2]);
    assert.deepEqual(fromArrays.variables, ["q", "qd"]);
    assert.deepEqual(fromArrays.series["q"], [0.0, 0.1, 0.19]);
    assert.deepEqual(fromArrays.series["qd"], [1.0, 0.9, 0.8]);
  });

  it("fast-fails Gate 0 on empty source or compiler error diagnostics and skips Gates 1-3", () => {
    const emptyReport = evaluateActiveModelVerification({
      sourceCode: "   ",
      dialect: "modelica",
      diagnostics: [],
      checks: [],
    });
    assert.equal(emptyReport.hardPass, false);
    assert.equal(emptyReport.compositeReward, 0);
    assert.deepEqual(
      emptyReport.gates.map((g) => g.status),
      ["fail", "skipped", "skipped", "skipped"],
    );

    const errReport = evaluateActiveModelVerification({
      sourceCode: "model Foo end Foo;",
      dialect: "modelica",
      diagnostics: [{ severity: "error", line: 1, message: "M2002: Variable 'x' not found." }],
      checks: [],
    });
    assert.equal(errReport.hardPass, false);
    assert.deepEqual(
      errReport.gates.map((g) => g.status),
      ["fail", "skipped", "skipped", "skipped"],
    );
    assert.equal(errReport.gates[0].diagnostics.length, 1);

    const warnReport = evaluateActiveModelVerification({
      sourceCode: "model Foo end Foo;",
      dialect: "modelica",
      diagnostics: [{ severity: "warning", line: 1, message: "Unused parameter" }],
      simSeries: SAMPLE_SERIES,
      checks: [],
    });
    assert.equal(warnReport.hardPass, true);
    assert.equal(warnReport.gates[0].status, "pass");
  });

  it("fast-fails Gate 1 on BLT algebraic loops or BLT errors and passes when loop-free", () => {
    const loopReport = evaluateActiveModelVerification({
      sourceCode: "model Loop end Loop;",
      dialect: "modelica",
      diagnostics: [],
      blt: { blocksCount: 3, algebraicLoops: 1, statesCount: 2, equationsCount: 4 },
      simSeries: SAMPLE_SERIES,
      checks: [],
    });
    assert.equal(loopReport.hardPass, false);
    assert.deepEqual(
      loopReport.gates.map((g) => g.status),
      ["pass", "fail", "skipped", "skipped"],
    );
    assert.equal(loopReport.compositeReward, 0.2);

    const cleanReport = evaluateActiveModelVerification({
      sourceCode: "model Clean end Clean;",
      dialect: "modelica",
      diagnostics: [],
      blt: { blocksCount: 4, algebraicLoops: 0, statesCount: 2, equationsCount: 4 },
      simSeries: SAMPLE_SERIES,
      checks: [],
    });
    assert.equal(cleanReport.hardPass, true);
    assert.equal(cleanReport.gates[1].status, "pass");
    assert.ok(cleanReport.gates[1].summary.includes("0 algebraic loops"));
  });

  it("reports pending at Gate 2 without simulation data, fails on error/NaN, and passes on finite series", () => {
    const pendingReport = evaluateActiveModelVerification({
      sourceCode: "model M end M;",
      dialect: "modelica",
      diagnostics: [],
      simSeries: null,
      checks: [],
    });
    assert.equal(pendingReport.hardPass, false);
    assert.deepEqual(
      pendingReport.gates.map((g) => g.status),
      ["pass", "pass", "pending", "pending"],
    );

    const simErrReport = evaluateActiveModelVerification({
      sourceCode: "model M end M;",
      dialect: "modelica",
      diagnostics: [],
      simulationError: "CVODE failed to converge",
      checks: [],
    });
    assert.deepEqual(
      simErrReport.gates.map((g) => g.status),
      ["pass", "pass", "fail", "skipped"],
    );

    const nanSeries: RlvrSimulationSeries = {
      time: [0, 0.5, 1.0],
      variables: ["x"],
      series: { x: [1.0, Number.NaN, 2.0] },
    };
    const nanReport = evaluateActiveModelVerification({
      sourceCode: "model M end M;",
      dialect: "modelica",
      diagnostics: [],
      simSeries: nanSeries,
      checks: [],
    });
    assert.equal(nanReport.gates[2].status, "fail");
    assert.ok(nanReport.gates[2].summary.includes("x"));
  });

  it("evaluates all 5 metric check operators with afterTime filtering and computes composite reward", () => {
    const checks: RlvrMetricCheck[] = [
      { id: "c1", variable: "arm.phi", operator: "max_le", target: 1.1 },
      { id: "c2", variable: "arm.w", operator: "min_ge", target: -0.1 },
      { id: "c3", variable: "arm.phi", operator: "always_in", target: 0.99, upper: 1.06, afterTime: 0.6 },
      { id: "c4", variable: "arm.phi", operator: "final_in", target: 0.98, upper: 1.02 },
      { id: "c5", variable: "arm.phi", operator: "abs_err_le", target: 1.0, upper: 0.01 },
    ];

    for (const c of checks) {
      const res = evaluateMetricCheck(c, SAMPLE_SERIES);
      assert.equal(res.passed, true, `expected check ${c.id} (${c.operator}) to pass: ${res.observedSummary}`);
      assert.equal(res.score, 1.0);
    }

    const passReport = evaluateActiveModelVerification({
      sourceCode: "model Arm end Arm;",
      dialect: "modelica",
      diagnostics: [],
      blt: { blocksCount: 2, algebraicLoops: 0, statesCount: 2, equationsCount: 2 },
      simSeries: SAMPLE_SERIES,
      checks,
      elapsedMs: 12.4,
    });
    assert.equal(passReport.hardPass, true);
    assert.equal(passReport.compositeReward, 1);

    const failingChecks: RlvrMetricCheck[] = [{ id: "fail1", variable: "arm.phi", operator: "max_le", target: 0.95 }];
    const failReport = evaluateActiveModelVerification({
      sourceCode: "model Arm end Arm;",
      dialect: "modelica",
      diagnostics: [],
      simSeries: SAMPLE_SERIES,
      checks: failingChecks,
    });
    assert.equal(failReport.hardPass, false);
    assert.equal(failReport.gates[3].status, "fail");
    assert.ok(failReport.compositeReward < 1 && failReport.compositeReward >= 0.65);

    const stats = computeVariableStats(SAMPLE_SERIES);
    assert.equal(stats["arm.phi"].min, 0);
    assert.equal(stats["arm.phi"].max, 1.05);
    assert.equal(stats["arm.phi"].final, 1.0);

    const payload = buildVerdictPayload(
      { documentUri: "file:///Arm.mo", activeFileName: "Arm.mo", dialect: "modelica" },
      passReport,
    );
    assert.equal(payload["verified"], true);
    assert.equal(payload["reward"], 1);
    assert.equal((payload["gates"] as unknown[]).length, 4);
  });

  it("returns 4 pending gates when empty source is opened with a manifest", () => {
    const report = evaluateActiveModelVerification({
      sourceCode: "",
      dialect: "modelica",
      diagnostics: [],
      checks: [],
      hasManifest: true,
    });
    assert.equal(report.hardPass, false);
    assert.equal(report.compositeReward, 0);
    assert.deepEqual(
      report.gates.map((g) => g.status),
      ["pending", "pending", "pending", "pending"],
    );
  });

  it("round-trips valid spec checks JSON and rejects malformed entries", () => {
    const checks: RlvrMetricCheck[] = [
      { id: "chk-1", variable: "v_out", operator: "always_in", target: 11.4, upper: 12.6, afterTime: 0.004 },
      { id: "chk-2", variable: "i_L", operator: "max_le", target: 6.5 },
    ];
    const encoded = serializeChecksJson(checks);
    const decoded = parseChecksJson(encoded);
    assert.deepEqual(decoded, checks);

    assert.deepEqual(parseChecksJson("not json"), []);
    assert.deepEqual(parseChecksJson("{}"), []);
    const filtered = parseChecksJson(
      JSON.stringify([
        { id: "ok", variable: "x", operator: "min_ge", target: 1 },
        { id: "bad-op", variable: "x", operator: "unknown", target: 1 },
        { id: "bad-num", variable: "x", operator: "min_ge", target: "NaN" },
        null,
      ]),
    );
    assert.equal(filtered.length, 1);
    assert.equal(filtered[0].id, "ok");
  });
});
