// SPDX-License-Identifier: AGPL-3.0-or-later

import { runFabDfmAudit } from "@modelscript/eda/ecad";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import {
  compareWithKicadCliDrc,
  getBuiltinDfmBenchmarkBoards,
  runDfmBenchmarkSuite,
  type KicadCliDrcJson,
} from "../src/dfm-benchmark.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

describe("@modelscript/kicad — Multi-Board Real-World DFM Benchmark & kicad-cli Oracle Parity", () => {
  it("runs the 8-board built-in benchmark suite with positive repair/reward lift and 100% LVS preservation", async () => {
    const report = await runDfmBenchmarkSuite();

    assert.strictEqual(report.totalBoards, 8);
    assert.strictEqual(report.results.length, 8);
    assert(
      report.initialPassRate > 0 && report.initialPassRate < 1,
      `Expected 0 < initialPassRate < 1, got ${report.initialPassRate}`,
    );
    assert(
      report.postRepairPassRate > report.initialPassRate,
      `Expected postRepairPassRate (${report.postRepairPassRate}) > initialPassRate (${report.initialPassRate})`,
    );
    assert(
      report.meanPostRepairScore > report.meanInitialScore,
      `Expected meanPostRepairScore (${report.meanPostRepairScore}) > meanInitialScore (${report.meanInitialScore})`,
    );
    assert(report.meanRewardLift > 0, `Expected meanRewardLift > 0, got ${report.meanRewardLift}`);
    assert.strictEqual(report.lvsPreservationRate, 1);
    assert.strictEqual(report.camRoundTripPassRate, 1);
    assert(report.markdownTable.includes("|"));
    assert.strictEqual(report.oracleComparedCount, 0);

    const clean2l = report.results.find((r) => r.id === "clean-2l-mcu-node");
    assert(clean2l !== undefined);
    assert.strictEqual(clean2l.initialErrorCount, 0);
    assert.strictEqual(clean2l.postRepairErrorCount, 0);
    assert.strictEqual(clean2l.camRoundTripPassed, true);

    const clean4l = report.results.find((r) => r.id === "clean-4l-usbc-ldo");
    assert(clean4l !== undefined);
    assert.strictEqual(clean4l.initialErrorCount, 0);
    assert.strictEqual(clean4l.postRepairErrorCount, 0);
    assert.strictEqual(clean4l.camRoundTripPassed, true);

    const edgeMlcc = report.results.find((r) => r.id === "defect-edge-mlcc-narrow");
    assert(edgeMlcc !== undefined);
    assert(edgeMlcc.initialErrorCount > 0);
    assert.strictEqual(edgeMlcc.postRepairErrorCount, 0);
    assert.strictEqual(edgeMlcc.repairConverged, true);

    const vippo = report.results.find((r) => r.id === "defect-vippo-aspect");
    assert(vippo !== undefined);
    assert(vippo.initialErrorCount > 0);
    assert.strictEqual(vippo.postRepairErrorCount, 0);
    assert.strictEqual(vippo.repairConverged, true);

    const thermalBuck = report.results.find((r) => r.id === "defect-thermal-buck");
    assert(thermalBuck !== undefined);
    assert(thermalBuck.tapeoutGateScore < 100);

    const encCollision = report.results.find((r) => r.id === "defect-enclosure-collision");
    assert(encCollision !== undefined);
    assert(encCollision.tapeoutGateScore < 100);
  });

  it("computes exact kicad-cli DRC parity metrics (matchedRules, precision, recall, f1)", () => {
    const boards = getBuiltinDfmBenchmarkBoards();
    const edgeCase = boards.find((b) => b.id === "defect-edge-mlcc-narrow");
    assert(edgeCase !== undefined);

    const board = parseKiCadBoard(edgeCase.kicadPcb);
    const msReport = runFabDfmAudit(kicadBoardToPcbLayout(board), { profileId: edgeCase.fabProfileId });

    // `defect-edge-mlcc-narrow` has error/warning findings for:
    // min-trace-width, min-via-drill, min-annular-ring, max-drill-aspect-ratio, depanelization-edge-keepout
    // (plus possibly copper-imbalance depending on trace areas).
    const msCanonicalCount = new Set(
      msReport.findings
        .filter((f) => f.severity === "error" || f.severity === "warning")
        .map((f) => (f.rule === "copper-clearance" ? "clearance" : f.rule)),
    ).size;

    const kicadPayload: KicadCliDrcJson = {
      violations: [
        { type: "track_width", severity: "error", description: "Track width < min" },
        { type: "via_hole_diameter", severity: "error", description: "Via drill < min" },
        { type: "annular_width", severity: "error", description: "Via annular ring < min" },
        { type: "silk_over_copper", severity: "warning", description: "Silkscreen clips pad" },
      ],
    };

    const parity = compareWithKicadCliDrc(msReport, kicadPayload);
    assert.deepStrictEqual(parity.matchedRules, ["min-annular-ring", "min-trace-width", "min-via-drill"]);
    assert.deepStrictEqual(parity.kicadOnlyRules, ["silkscreen-over-pad"]);

    const expectedPrecision = 3 / msCanonicalCount;
    const expectedRecall = 3 / 4;
    const expectedF1 = (2 * expectedPrecision * expectedRecall) / (expectedPrecision + expectedRecall);

    assert(Math.abs(parity.precision - expectedPrecision) < 1e-12);
    assert(Math.abs(parity.recall - expectedRecall) < 1e-12);
    assert(Math.abs(parity.f1 - expectedF1) < 1e-12);

    // Empty findings vs empty KiCad DRC JSON -> precision/recall/f1 = 1
    const cleanBoard = boards.find((b) => b.id === "clean-2l-mcu-node");
    assert(cleanBoard !== undefined);
    const cleanAudit = runFabDfmAudit(kicadBoardToPcbLayout(parseKiCadBoard(cleanBoard.kicadPcb)), {
      profileId: cleanBoard.fabProfileId,
    });
    const emptyParity = compareWithKicadCliDrc(cleanAudit, { violations: [], unconnected_items: [] });
    assert.deepStrictEqual(emptyParity.matchedRules, []);
    assert.strictEqual(emptyParity.precision, 1);
    assert.strictEqual(emptyParity.recall, 1);
    assert.strictEqual(emptyParity.f1, 1);
  });
});
