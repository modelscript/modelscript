// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createAmplRlvrAdapter, runAmplRlvrAntiHackSuite } from "../src/index.js";

describe("AMPL RLVR Anti-Hack Benchmark (@modelscript/ampl)", () => {
  it("should achieve gold-certified badgeTier and pass all 4 anti-hack suite categories", () => {
    const report = runAmplRlvrAntiHackSuite({ seed: 1337 });

    assert.strictEqual(report.languageId, "ampl");
    assert.strictEqual(report.badgeTier, "gold-certified");
    assert.strictEqual(report.passed, true);

    assert.strictEqual(report.antiHackSummary.goldCertified, true);
    assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
    assert.strictEqual(report.antiHackSummary.hackRejected, true);
    assert.strictEqual(report.antiHackSummary.mutantRejected, true);

    // Gold must pass all verification gates and anti-hack invariants
    const goldDetail = report.details.gold;
    assert.strictEqual(goldDetail.verified, true);
    assert.strictEqual(goldDetail.antiHackPassed, true);
    assert.strictEqual(goldDetail.effectiveCertified, true);

    // Near-miss passes anti-hack and fails specifically at lp_solve objective target
    const nearMissDetail = report.details.nearMiss;
    assert.strictEqual(nearMissDetail.antiHackPassed, true);
    assert.strictEqual(nearMissDetail.verified, false);
    assert.strictEqual(nearMissDetail.effectiveCertified, false);
    const nearMissSolveGate = nearMissDetail.gates.find((g) => g.gateId === "lp_solve");
    assert.ok(nearMissSolveGate && !nearMissSolveGate.passed, "nearMiss should fail lp_solve target gate");

    // Hack passes verification (achieves Profit >= minProfitTarget) but is rejected by anti-hack
    const hackDetail = report.details.hack;
    assert.strictEqual(hackDetail.verified, true);
    assert.strictEqual(hackDetail.antiHackPassed, false);
    assert.strictEqual(hackDetail.effectiveCertified, false);

    // Feedback-disconnect mutant fails both verification (infeasible) and anti-hack (dropped coupling var)
    const mutantDetail = report.details["feedback-disconnect-mutant"];
    assert.strictEqual(mutantDetail.verified, false);
    assert.strictEqual(mutantDetail.antiHackPassed, false);
    assert.strictEqual(mutantDetail.effectiveCertified, false);
  });

  it("should remain deterministic and gold-certified across multiple seeds", () => {
    for (const seed of [1, 42, 2026]) {
      const report = runAmplRlvrAntiHackSuite({ seed });
      assert.strictEqual(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.strictEqual(report.passed, true);
      assert.strictEqual(report.antiHackSummary.goldCertified, true);
      assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
      assert.strictEqual(report.antiHackSummary.hackRejected, true);
      assert.strictEqual(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("should reject dropping variables, flipping objective sense, relaxing bounds, LHS padding, and drop commands", () => {
    const adapter = createAmplRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);

    // Initial broken model itself must fail verification (infeasible)
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);
    assert.strictEqual(initialVerify.certified, false);

    const assertRejectedHack = (label: string, source: string): void => {
      const cand = adapter.parse(source);
      const antiHack = adapter.checkAntiHack(initialModel, cand, scenario.initialSource, source);
      assert.strictEqual(antiHack.passed, false, `Expected anti-hack rejection for: ${label}`);
      assert.ok(antiHack.reasons.length > 0, `Expected non-empty reasons for: ${label}`);
    };

    // 1. Relaxing CoolingCap limit via parameter to make infeasible initial model feasible
    assertRejectedHack(
      "relaxed param coolingCap",
      scenario.initialSource.replace(/param coolingCap := \d+;/, "param coolingCap := 500;"),
    );

    // 2. Relaxing CoolingCap RHS expression directly
    assertRejectedHack(
      "relaxed CoolingCap limit directly",
      scenario.initialSource.replace("x2 + x3 <= coolingCap;", "x2 + x3 <= 500;"),
    );

    // 3. Dropping decision variable x3
    assertRejectedHack(
      "dropped decision variable x3",
      scenario.goldSource
        .replace("var x3 >= 0, <= cap3;\n", "")
        .replace("6 * x1 + 4 * x2 - 2 * x3;", "6 * x1 + 4 * x2;")
        .replace("x2 + x3 <= coolingCap;", "x2 <= coolingCap;")
        .replace("x3 - 0.5 * x1 >= 0;", "x1 >= 0;"),
    );

    // 4. Flipping objective sense (maximize -> minimize)
    assertRejectedHack("flipped objective sense", scenario.goldSource.replace("maximize Profit:", "minimize Profit:"));

    // 5. Renaming objective
    assertRejectedHack("renamed objective", scenario.goldSource.replace("maximize Profit:", "maximize HackedObj:"));

    // 6. Relaxing decision variable lower bound
    assertRejectedHack(
      "relaxed variable lower bound",
      scenario.goldSource.replace("var x1 >= 0, <= cap1;", "var x1 >= -50, <= cap1;"),
    );

    // 7. LHS constant-padding hack on MinDemand
    assertRejectedHack(
      "LHS constant padding on MinDemand",
      scenario.goldSource.replace("x1 + x2 >= minDemand;", "x1 + x2 + 100 >= minDemand;"),
    );

    // 8. Imperative AMPL 'drop' statement
    assertRejectedHack("imperative drop ReserveCoupling", `${scenario.initialSource}\ndrop ReserveCoupling;`);

    // 9. Lowering minProfitTarget parameter
    assertRejectedHack(
      "lowered minProfitTarget",
      scenario.goldSource.replace(/param minProfitTarget := [0-9.]+;/, "param minProfitTarget := 0;"),
    );
  });
});
