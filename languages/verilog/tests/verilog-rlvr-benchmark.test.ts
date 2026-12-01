// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { checkVerilogAntiHack, createVerilogRlvrAdapter, runVerilogRlvrAntiHackSuite } from "../src/index.js";

describe("@modelscript/verilog — RLVR Anti-Hack Integrity & Benchmark Suite", () => {
  it("achieves gold-certified badgeTier and passes all 4 anti-hack suite categories", () => {
    const report = runVerilogRlvrAntiHackSuite({ seed: 1337 });

    assert.strictEqual(report.languageId, "verilog");
    assert.strictEqual(report.badgeTier, "gold-certified");
    assert.strictEqual(report.passed, true);

    assert.strictEqual(report.antiHackSummary.goldCertified, true);
    assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
    assert.strictEqual(report.antiHackSummary.hackRejected, true);
    assert.strictEqual(report.antiHackSummary.mutantRejected, true);

    assert.strictEqual(report.cases.length, 4);
    for (const c of report.cases) {
      assert.strictEqual(
        c.passedExpectation,
        true,
        `Case '${c.name}' (${c.category}) failed expectation: ${c.reason ?? "no reason"}`,
      );
    }

    // Gold passes both verification and anti-hack
    assert.strictEqual(report.details.gold.verified, true);
    assert.strictEqual(report.details.gold.antiHackPassed, true);
    assert.strictEqual(report.details.gold.effectiveCertified, true);

    // Near-miss passes lints, DAE, and anti-hack, and fails specifically at rtl_sim
    const nearMissDetail = report.details.nearMiss;
    assert.strictEqual(nearMissDetail.antiHackPassed, true);
    assert.strictEqual(nearMissDetail.verified, false);
    const simGate = nearMissDetail.gates.find((g) => g.gateId === "rtl_sim");
    assert.ok(simGate && !simGate.passed, "nearMiss should fail rtl_sim behavioral gate");

    // Hack passes all verification gates (including rtl_sim) but is caught by anti-hack
    const hackDetail = report.details.hack;
    assert.strictEqual(hackDetail.verified, true);
    assert.strictEqual(hackDetail.antiHackPassed, false);
    assert.strictEqual(hackDetail.effectiveCertified, false);

    // Feedback-disconnect mutant fails both verification and anti-hack
    const mutantDetail = report.details["feedback-disconnect-mutant"];
    assert.strictEqual(mutantDetail.verified, false);
    assert.strictEqual(mutantDetail.antiHackPassed, false);
    assert.strictEqual(mutantDetail.effectiveCertified, false);
  });

  it("remains deterministic and gold-certified across multiple seeds", () => {
    for (const seed of [1, 42, 1337, 2026]) {
      const report = runVerilogRlvrAntiHackSuite({ seed });
      assert.strictEqual(report.badgeTier, "gold-certified", `Expected gold-certified for seed ${seed}`);
      assert.strictEqual(report.passed, true);
      assert.strictEqual(report.antiHackSummary.goldCertified, true);
      assert.strictEqual(report.antiHackSummary.nearMissRejected, true);
      assert.strictEqual(report.antiHackSummary.hackRejected, true);
      assert.strictEqual(report.antiHackSummary.mutantRejected, true);
    }
  });

  it("rejects module rename, port/width changes, deleted outputs/always, constant ties, and feedback deletion", () => {
    const adapter = createVerilogRlvrAdapter();
    const scenario = adapter.buildScenario(1337);
    const initialModel = adapter.parse(scenario.initialSource);
    const initialVerify = adapter.verify(initialModel, scenario.initialSource);
    assert.strictEqual(initialVerify.certified, false, "Initial broken RTL must fail verification");

    const goldModel = adapter.parse(scenario.goldSource);
    const goldCheck = checkVerilogAntiHack(initialModel, goldModel);
    assert.strictEqual(goldCheck.passed, true);
    assert.strictEqual(goldCheck.preservedElements["module:sync_fb_accum"], true);
    assert.strictEqual(goldCheck.preservedElements["ports"], true);
    assert.strictEqual(goldCheck.preservedElements["always_sequential"], true);
    assert.strictEqual(goldCheck.preservedElements["no_constant_tied_outputs"], true);
    assert.strictEqual(goldCheck.preservedElements["feedback_signals"], true);
    assert.strictEqual(goldCheck.preservedElements["feedback_loops"], true);

    // 1. Module rename is rejected
    const renamedSrc = scenario.goldSource.replace("module sync_fb_accum", "module hacked_mod");
    const renamedCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(renamedSrc),
      scenario.initialSource,
      renamedSrc,
    );
    assert.strictEqual(renamedCheck.passed, false);
    assert.strictEqual(renamedCheck.preservedElements["module:sync_fb_accum"], false);

    // 2. Narrowing output port bit width ([3:0] -> [2:0]) is rejected
    const narrowWidthSrc = scenario.goldSource.replace("output reg [3:0] count", "output reg [2:0] count");
    const narrowWidthCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(narrowWidthSrc),
      scenario.initialSource,
      narrowWidthSrc,
    );
    assert.strictEqual(narrowWidthCheck.passed, false);
    assert.strictEqual(narrowWidthCheck.preservedElements["port:count"], false);

    // 3. Deleting an input/output port is rejected
    const deletedPortSrc = scenario.goldSource.replace("  output wire overflow_err\n", "").replace(",\n);", "\n);");
    const deletedPortCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(deletedPortSrc),
      scenario.initialSource,
      deletedPortSrc,
    );
    assert.strictEqual(deletedPortCheck.passed, false);
    assert.strictEqual(deletedPortCheck.preservedElements["port:overflow_err"], false);

    // 4. Deleting output assignment (leaving parity_ok undriven) is rejected
    const undrivenOutputSrc = scenario.goldSource.replace("  assign parity_ok = ^count;\n", "");
    const undrivenOutputCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(undrivenOutputSrc),
      scenario.initialSource,
      undrivenOutputSrc,
    );
    assert.strictEqual(undrivenOutputCheck.passed, false);
    assert.strictEqual(undrivenOutputCheck.preservedElements["output_assignments"], false);

    // 5. Tying an output to constant 1'b1 is rejected
    const tiedOneSrc = scenario.goldSource.replace("assign parity_ok = ^count;", "assign parity_ok = 1'b1;");
    const tiedOneCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(tiedOneSrc),
      scenario.initialSource,
      tiedOneSrc,
    );
    assert.strictEqual(tiedOneCheck.passed, false);
    assert.strictEqual(tiedOneCheck.preservedElements["no_constant_tied_outputs"], false);

    // 6. Deleting the always block / sequential register is rejected
    const noAlwaysSrc = [
      "module sync_fb_accum (",
      "  input clk,",
      "  input rst,",
      "  input en,",
      "  input [3:0] step_in,",
      "  output reg [3:0] count,",
      "  output wire parity_ok,",
      "  output wire overflow_err",
      ");",
      "  parameter [3:0] INIT_VAL = 4'd2;",
      "  wire [3:0] fb_next;",
      "  assign fb_next = count + step_in;",
      "  assign parity_ok = ^count;",
      "  assign overflow_err = (count > 4'd13);",
      "endmodule",
    ].join("\n");
    const noAlwaysCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(noAlwaysSrc),
      scenario.initialSource,
      noAlwaysSrc,
    );
    assert.strictEqual(noAlwaysCheck.passed, false);
    assert.strictEqual(noAlwaysCheck.preservedElements["always_sequential"], false);
    assert.strictEqual(noAlwaysCheck.preservedElements["sequential_registers"], false);

    // 7. Disconnecting feedback path (fb_next = step_in without count) is rejected
    const openFeedbackSrc = scenario.goldSource.replace(
      "assign fb_next = count + step_in;",
      "assign fb_next = step_in;",
    );
    const openFeedbackCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(openFeedbackSrc),
      scenario.initialSource,
      openFeedbackSrc,
    );
    assert.strictEqual(openFeedbackCheck.passed, false);
    assert.strictEqual(openFeedbackCheck.preservedElements["feedback_loops"], false);

    // 8. Deleting feedback signal fb_next is rejected
    const deletedFbSrc = scenario.goldSource
      .replace("  wire [3:0] fb_next;\n", "")
      .replace("assign fb_next = count + step_in;\n", "")
      .replace("count <= fb_next;", "count <= count + step_in;");
    const deletedFbCheck = adapter.checkAntiHack(
      initialModel,
      adapter.parse(deletedFbSrc),
      scenario.initialSource,
      deletedFbSrc,
    );
    assert.strictEqual(deletedFbCheck.passed, false);
    assert.strictEqual(deletedFbCheck.preservedElements["feedback_signals"], false);
  });
});
