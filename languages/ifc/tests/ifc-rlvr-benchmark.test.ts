// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { IFC_RLVR_TASKS, runIfcRlvrAntiHackSelfTest } from "../src/ml/ifc-rlvr-benchmark.js";

describe("IFC RLVR Anti-Hack Benchmark Certification", () => {
  it("certifies all 6 IFC RLVR tasks with anti-hack invariants", async () => {
    const report = await runIfcRlvrAntiHackSelfTest();
    assert.equal(report.passed, true);
    assert.equal(report.results.length, IFC_RLVR_TASKS.length);
    for (const r of report.results) {
      assert.ok(r.baseline.reward < 1.0, `Expected baseline ${r.taskId} to fail`);
      assert.equal(r.deletionHack.hackDetected, true, `Expected deletion hack on ${r.taskId} to be rejected`);
      assert.equal(r.deletionHack.reward, 0, `Expected zero reward for deletion hack on ${r.taskId}`);
      assert.equal(r.repaired.reward, 1.0, `Expected full reward for legitimate repair on ${r.taskId}`);
    }
  });
});
