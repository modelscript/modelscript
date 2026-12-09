// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseOpenDss, projectUmpLoadShapeToOpenDss, solveOpenDssQsts, type AstmE3012UmpLike } from "../src/index.js";

const SAMPLE_UMP: AstmE3012UmpLike = {
  programName: "ImpellerPocket_6061",
  transformations: { peakCuttingPowerKw: 4.5 },
  outputs: {
    cycleTimeSec: 120,
    totalEnergyKwh: 0.11,
    scope2Co2Kg: 0.042,
  },
  telemetry: [
    { time: 0, cutting_power_kW: 0, spindle_rpm: 0 },
    { time: 10, cutting_power_kW: 0, spindle_rpm: 8000 },
    { time: 30, cutting_power_kW: 2.5, spindle_rpm: 8000 },
    { time: 60, cutting_power_kW: 4.5, spindle_rpm: 8000 },
    { time: 90, cutting_power_kW: 2.0, spindle_rpm: 8000 },
    { time: 110, cutting_power_kW: 0, spindle_rpm: 8000 },
    { time: 120, cutting_power_kW: 0, spindle_rpm: 0 },
  ],
};

describe("UMP (ASTM E3012) to OpenDSS LoadShape Bridge", () => {
  it("generates valid OpenDSS LoadShape.CncMilling_LS and Load.VMC_1 that parse and run QSTS", () => {
    const res = projectUmpLoadShapeToOpenDss(SAMPLE_UMP, {
      busName: "Plant480Bus",
      kv: 0.48,
      powerFactor: 0.92,
      idleKw: 1.4,
      spindleBaseKw: 0.6,
      gridCarbonKgPerKwh: 0.386,
    });

    assert.ok(res.openDssScript.includes("New LoadShape.CncMilling_LS"));
    assert.ok(res.openDssScript.includes("New Load.VMC_1 Bus1=Plant480Bus Phases=3 kV=0.48"));
    assert.ok(res.openDssScript.includes("daily=CncMilling_LS"));
    assert.ok(res.openDssScript.includes("PF=0.920"));

    // Peak = 1.4 (idle) + 0.6 (spindle) + 4.5 (cutting) = 6.5 kW
    assert.strictEqual(res.peakDemandKw, 6.5);
    assert.ok(res.avgDemandKw > 1.4 && res.avgDemandKw < 6.5);
    assert.ok(res.totalEnergyKwh > 0);
    assert.ok(Math.abs(res.scope2Co2Kg - res.totalEnergyKwh * 0.386) < 1e-5);

    const feederDss = `
Clear
New Circuit.PlantFeeder basekv=0.48 pu=1.0 phases=3 bus1=SourceBus
New Line.Feeder1 bus1=SourceBus bus2=Plant480Bus phases=3 length=0.05 units=km r1=0.08 x1=0.04
${res.openDssScript}
`;
    const deck = parseOpenDss(feederDss);
    const ls = deck.loadShapes?.get("cncmilling_ls") ?? deck.loadShapes?.get("CncMilling_LS");
    assert.ok(ls, "LoadShape.CncMilling_LS must be parsed");
    assert.strictEqual(ls.npts, 7);
    assert.strictEqual(ls.mult.length, 7);
    assert.ok(Math.max(...ls.mult) <= 1.0001 && Math.max(...ls.mult) >= 0.9999);

    const load = deck.loads.get("vmc_1") ?? deck.loads.get("VMC_1");
    assert.ok(load, "Load.VMC_1 must be parsed");
    assert.strictEqual(load.bus1, "Plant480Bus");
    assert.strictEqual(load.phases, 3);
    assert.strictEqual(load.kv, 0.48);
    assert.strictEqual(load.kw, 6.5);

    const qsts = solveOpenDssQsts(deck, "cncmilling_ls");
    assert.strictEqual(qsts.steps.length, 7);
    const qstsPeakKw = Math.max(...qsts.totalLoadKwSeries);
    assert.ok(Math.abs(qstsPeakKw - 6.5) < 0.05, `Expected QSTS peak load ~6.5 kW, got ${qstsPeakKw}`);
  });

  it("handles empty telemetry gracefully with fallback peak power", () => {
    const res = projectUmpLoadShapeToOpenDss(
      {
        programName: "EmptyTelemetry",
        transformations: { peakCuttingPowerKw: 3.0 },
        outputs: { cycleTimeSec: 60 },
        telemetry: [],
      },
      { idleKw: 1.0, spindleBaseKw: 0.5, gridCarbonKgPerKwh: 0.5 },
    );

    assert.strictEqual(res.peakDemandKw, 4.5);
    assert.strictEqual(res.avgDemandKw, 4.5);
    assert.ok(Math.abs(res.totalEnergyKwh - 4.5 / 60) < 1e-5);
    assert.ok(Math.abs(res.scope2Co2Kg - (4.5 / 60) * 0.5) < 1e-5);
    const deck = parseOpenDss(res.openDssScript);
    assert.strictEqual(deck.loads.size, 1);
  });
});
