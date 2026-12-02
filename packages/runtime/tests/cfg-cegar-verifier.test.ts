// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { type CfgAlarmSpec, lowerCfgAlarmToChc, runCegarRefinement } from "../src/formal/chc/index.js";
import { type ExprNode, type NonlinearConstraint } from "../src/formal/hc4_contractor.js";

function v(name: string): ExprNode {
  return { kind: "var", name };
}

function sub(left: ExprNode, right: ExprNode): ExprNode {
  return { kind: "sub", left, right };
}

function cmp(expr: ExprNode, rel: NonlinearConstraint["rel"], rhs: number): NonlinearConstraint {
  return { expr, rel, rhs };
}

describe("CFG -> CHC CEGAR Verifier (Orange -> Green / Red)", () => {
  it("should handle empty alarm lists cleanly", () => {
    const report = runCegarRefinement([]);
    assert.deepStrictEqual(report, {
      outcomes: [],
      greenCount: 0,
      redCount: 0,
      orangeCount: 0,
    });
  });

  it("should lower a CfgAlarmSpec into a canonical ChcSystem", () => {
    const alarm: CfgAlarmSpec = {
      id: "alarm_lower_1",
      kind: "array_oob",
      nodeId: "cfg_node_12",
      line: 42,
      message: "Potential array index out of bounds",
      variables: ["i", "n"],
      initConstraints: [cmp(v("i"), "==", 0), cmp(v("n"), "==", 10)],
      transitionConstraints: [
        cmp(sub(v("i_prime"), v("i")), "==", 1),
        cmp(sub(v("n_prime"), v("n")), "==", 0),
        cmp(sub(v("i"), v("n")), "<=", -2),
      ],
      safetyCondition: [cmp(sub(v("i"), v("n")), "<", 0)],
    };

    const chc = lowerCfgAlarmToChc(alarm);
    const pred = chc.getPredicate("Inv");
    assert.ok(pred);
    assert.deepStrictEqual(pred.varNames, ["i", "n"]);
    assert.strictEqual(chc.getFacts().length, 1);
    assert.strictEqual(chc.getRules().length, 1);
    assert.strictEqual(chc.getQueries().length, 1);
  });

  it("(a) should discharge safe loop alarms from Orange to Green with a non-empty invariant", () => {
    const safeDivAlarm: CfgAlarmSpec = {
      id: "alarm_safe_div",
      kind: "div_by_zero",
      nodeId: "bb_loop_body",
      line: 18,
      message: "Divisor might be zero inside loop",
      variables: ["divisor"],
      initConstraints: [cmp(v("divisor"), "==", 1)],
      transitionConstraints: [cmp(sub(v("divisor_prime"), v("divisor")), "==", 1)],
      safetyCondition: [cmp(v("divisor"), ">", 0)],
    };

    const safeBoundsAlarm: CfgAlarmSpec = {
      id: "alarm_safe_oob",
      kind: "array_oob",
      nodeId: "bb_idx_read",
      line: 29,
      message: "Index i might exceed array bound n",
      variables: ["i", "n"],
      initConstraints: [cmp(v("i"), "==", 0), cmp(v("n"), "==", 8)],
      transitionConstraints: [
        cmp(sub(v("i_prime"), v("i")), "==", 1),
        cmp(sub(v("n_prime"), v("n")), "==", 0),
        cmp(sub(v("i"), v("n")), "<=", -2),
      ],
      safetyCondition: [cmp(sub(v("i"), v("n")), "<", 0)],
    };

    // Requires CEGAR refinement via Craig interpolation to discover auxiliary invariant `step >= 1`
    const safeStepRefinedAlarm: CfgAlarmSpec = {
      id: "alarm_safe_step_cegar",
      kind: "assertion",
      nodeId: "bb_assert_pos",
      line: 55,
      message: "Counter x might become non-positive",
      variables: ["x", "step"],
      initConstraints: [cmp(v("x"), "==", 1), cmp(v("step"), "==", 1)],
      transitionConstraints: [
        cmp(sub(sub(v("x_prime"), v("x")), v("step")), "==", 0),
        cmp(sub(v("step_prime"), v("step")), "==", 0),
      ],
      safetyCondition: [cmp(v("x"), ">=", 1)],
    };

    const report = runCegarRefinement([safeDivAlarm, safeBoundsAlarm, safeStepRefinedAlarm]);

    assert.strictEqual(report.greenCount, 3);
    assert.strictEqual(report.redCount, 0);
    assert.strictEqual(report.orangeCount, 0);
    assert.strictEqual(report.outcomes.length, 3);

    for (const outcome of report.outcomes) {
      assert.strictEqual(outcome.status, "discharged");
      assert.strictEqual(outcome.classification, "green");
      assert.ok(outcome.invariant && outcome.invariant.trim().length > 0);
      assert.ok(outcome.iterations >= 1);
    }
  });

  it("(b) should witness buggy alarms from Orange to Red with a concrete counterexample", () => {
    const countdownDivByZero: CfgAlarmSpec = {
      id: "alarm_bug_div_zero",
      kind: "div_by_zero",
      nodeId: "bb_div_site",
      line: 74,
      message: "Countdown divisor reaches 0",
      variables: ["divisor"],
      initConstraints: [cmp(v("divisor"), "==", 3)],
      transitionConstraints: [cmp(sub(v("divisor_prime"), v("divisor")), "==", -1)],
      safetyCondition: [cmp(v("divisor"), ">=", 1)],
    };

    const overflowLoop: CfgAlarmSpec = {
      id: "alarm_bug_overflow",
      kind: "int_overflow",
      nodeId: "bb_add_site",
      line: 91,
      message: "Loop counter exceeds safe bound",
      variables: ["cnt"],
      initConstraints: [cmp(v("cnt"), "==", 0)],
      transitionConstraints: [cmp(sub(v("cnt_prime"), v("cnt")), "==", 1)],
      safetyCondition: [cmp(v("cnt"), "<=", 2)],
    };

    const report = runCegarRefinement([countdownDivByZero, overflowLoop], {
      maxFrames: 10,
      maxIterations: 5,
    });

    assert.strictEqual(report.greenCount, 0);
    assert.strictEqual(report.redCount, 2);
    assert.strictEqual(report.orangeCount, 0);

    const divOutcome = report.outcomes[0];
    assert.ok(divOutcome);
    assert.strictEqual(divOutcome.alarmId, "alarm_bug_div_zero");
    assert.strictEqual(divOutcome.status, "witnessed");
    assert.strictEqual(divOutcome.classification, "red");
    assert.ok(divOutcome.counterexample);
    assert.ok(typeof divOutcome.counterexample["divisor"] === "number");
    assert.ok(divOutcome.counterexample["divisor"] < 1);

    const ovfOutcome = report.outcomes[1];
    assert.ok(ovfOutcome);
    assert.strictEqual(ovfOutcome.alarmId, "alarm_bug_overflow");
    assert.strictEqual(ovfOutcome.status, "witnessed");
    assert.strictEqual(ovfOutcome.classification, "red");
    assert.ok(ovfOutcome.counterexample);
    assert.ok(typeof ovfOutcome.counterexample["cnt"] === "number");
    assert.ok(ovfOutcome.counterexample["cnt"] > 2);
  });

  it("(c) should return Orange (inconclusive) when maxFrames or budget is exceeded", () => {
    const deepCounterAlarm: CfgAlarmSpec = {
      id: "alarm_deep_budget",
      kind: "shift_ub",
      nodeId: "bb_shift",
      line: 108,
      message: "Shift amount may exceed width at depth 4",
      variables: ["s"],
      initConstraints: [cmp(v("s"), "==", 0)],
      transitionConstraints: [cmp(sub(v("s_prime"), v("s")), "==", 1)],
      safetyCondition: [cmp(v("s"), "<=", 3)],
    };

    const tightFramesReport = runCegarRefinement([deepCounterAlarm], {
      maxFrames: 2,
      maxIterations: 3,
    });
    assert.strictEqual(tightFramesReport.greenCount, 0);
    assert.strictEqual(tightFramesReport.redCount, 0);
    assert.strictEqual(tightFramesReport.orangeCount, 1);
    const tightOutcome = tightFramesReport.outcomes[0];
    assert.ok(tightOutcome);
    assert.strictEqual(tightOutcome.status, "inconclusive");
    assert.strictEqual(tightOutcome.classification, "orange");
    assert.strictEqual(tightOutcome.alarmId, "alarm_deep_budget");

    const zeroBudgetReport = runCegarRefinement([deepCounterAlarm], {
      maxFrames: 0,
      maxIterations: 5,
    });
    assert.strictEqual(zeroBudgetReport.orangeCount, 1);
    const zeroOutcome = zeroBudgetReport.outcomes[0];
    assert.ok(zeroOutcome);
    assert.strictEqual(zeroOutcome.status, "inconclusive");
    assert.strictEqual(zeroOutcome.classification, "orange");
    assert.strictEqual(zeroOutcome.iterations, 0);
  });

  it("should aggregate mixed Green, Red, and Orange counts accurately in a single batch", () => {
    const safeAlarm: CfgAlarmSpec = {
      id: "batch_green",
      kind: "null_deref",
      nodeId: "bb_ptr",
      line: 10,
      message: "Pointer stays non-null",
      variables: ["p"],
      initConstraints: [cmp(v("p"), "==", 1)],
      transitionConstraints: [cmp(sub(v("p_prime"), v("p")), "==", 1)],
      safetyCondition: [cmp(v("p"), ">=", 1)],
    };

    const buggyAlarm: CfgAlarmSpec = {
      id: "batch_red",
      kind: "div_by_zero",
      nodeId: "bb_div",
      line: 20,
      message: "Immediate zero divisor",
      variables: ["d"],
      initConstraints: [cmp(v("d"), "==", 0)],
      transitionConstraints: [cmp(sub(v("d_prime"), v("d")), "==", 0)],
      safetyCondition: [cmp(v("d"), ">=", 1)],
    };

    const budgetAlarm: CfgAlarmSpec = {
      id: "batch_orange",
      kind: "array_oob",
      nodeId: "bb_oob",
      line: 30,
      message: "Deep index bound violation",
      variables: ["k"],
      initConstraints: [cmp(v("k"), "==", 0)],
      transitionConstraints: [cmp(sub(v("k_prime"), v("k")), "==", 1)],
      safetyCondition: [cmp(v("k"), "<=", 5)],
    };

    const report = runCegarRefinement([safeAlarm, buggyAlarm, budgetAlarm], {
      maxFrames: 2,
      maxIterations: 2,
    });

    assert.strictEqual(report.greenCount, 1);
    assert.strictEqual(report.redCount, 1);
    assert.strictEqual(report.orangeCount, 1);
    assert.strictEqual(report.outcomes[0]?.classification, "green");
    assert.strictEqual(report.outcomes[1]?.classification, "red");
    assert.strictEqual(report.outcomes[2]?.classification, "orange");
  });
});
