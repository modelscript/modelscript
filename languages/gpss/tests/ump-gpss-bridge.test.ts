// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lintGpss, parseGpss, projectUmpToGpss, simulateGpss, type AstmE3012UmpLike } from "../src/index.js";

const SAMPLE_UMP: AstmE3012UmpLike = {
  programName: "PocketBracket_6061",
  material: { id: "6061-T6", name: "Aluminum 6061-T6" },
  inputs: { toolCount: 2 },
  transformations: {
    maxToolWearFraction: 0.05,
    estimatedRaUm: 1.6,
    peakCuttingPowerKw: 3.2,
  },
  outputs: {
    cycleTimeSec: 120,
    cuttingTimeSec: 95,
    rapidTimeSec: 25,
    totalEnergyKwh: 0.14,
    scope2Co2Kg: 0.054,
  },
  collisions: [],
};

describe("UMP (ASTM E3012) to GPSS Bridge", () => {
  it("emits valid GPSS discrete-event code that parses, lints cleanly, and simulates", () => {
    const res = projectUmpToGpss(SAMPLE_UMP, {
      batchSize: 80,
      toolChangeDowntimeSec: 60,
      scrapRiskFactor: 0.02,
    });

    assert.ok(res.gpssCode.includes("GENERATE"));
    assert.ok(res.gpssCode.includes("QUEUE    VMC_Q"));
    assert.ok(res.gpssCode.includes("SEIZE    VMC_CELL"));
    assert.ok(res.gpssCode.includes("ADVANCE  120.00"));
    assert.ok(res.gpssCode.includes("TEST L"));
    assert.ok(res.gpssCode.includes("TRANSFER"));
    assert.ok(res.gpssCode.includes("RELEASE VMC_CELL"));
    assert.ok(res.gpssCode.includes("TERMINATE 1"));
    assert.ok(res.gpssCode.includes("START    80"));

    const model = parseGpss(res.gpssCode);
    assert.strictEqual(model.syntaxErrors.length, 0);
    assert.ok(model.facilities.has("VMC_CELL"));
    assert.ok(model.queues.has("VMC_Q"));
    assert.strictEqual(model.startCount, 80);

    const diags = lintGpss(model);
    assert.deepStrictEqual(diags, []);

    const sim = simulateGpss(model, { seed: 42 });
    assert.strictEqual(sim.completedTransactions, 80);
    assert.ok(sim.facilities["VMC_CELL"]!.entries >= 80);
  });

  it("computes tool changes, scrap, and throughput monotonically with wear and machine count", () => {
    const base = projectUmpToGpss(SAMPLE_UMP, { batchSize: 100, machineCount: 1, scrapRiskFactor: 0.03 });
    assert.strictEqual(base.expectedToolChangesPerBatch, 5);
    assert.ok(base.expectedScrapParts > 3 && base.expectedScrapParts < 4);
    assert.ok(base.expectedThroughputPartsPerHr > 25 && base.expectedThroughputPartsPerHr < 30);

    const multiCell = projectUmpToGpss(SAMPLE_UMP, { batchSize: 100, machineCount: 3, scrapRiskFactor: 0.03 });
    assert.ok(multiCell.expectedThroughputPartsPerHr > base.expectedThroughputPartsPerHr * 2.5);

    const zeroScrap = projectUmpToGpss(
      {
        ...SAMPLE_UMP,
        transformations: { maxToolWearFraction: 0 },
      },
      { batchSize: 50, scrapRiskFactor: 0 },
    );
    assert.strictEqual(zeroScrap.expectedToolChangesPerBatch, 0);
    assert.strictEqual(zeroScrap.expectedScrapParts, 0);
    const zeroModel = parseGpss(zeroScrap.gpssCode);
    assert.deepStrictEqual(lintGpss(zeroModel), []);
  });
});
