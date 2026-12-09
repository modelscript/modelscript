// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getSysmlParser } from "../src/factory.js";
import { projectUmpToSysml2, verifySysml2UmpRequirements, type Sysml2UmpInput } from "../src/ump-e3012-verifier.js";

function makeSampleUmp(overrides: Partial<Sysml2UmpInput> = {}): Sysml2UmpInput {
  return {
    standard: "ASTM E3012-20",
    programName: "PocketMill_6061",
    format: "gcode",
    material: {
      id: "6061-T6",
      name: "Aluminum 6061-T6",
      densityKgPerM3: 2700,
      specificCuttingEnergyJPerMm3: 1.15,
      embodiedCo2KgPerKg: 8.2,
      rawStockCostUsdPerKg: 6.5,
      taylorC: 420,
      taylorN: 0.35,
    },
    inputs: {
      stockVolumeMm3: 240000,
      stockMassKg: 0.648,
      stockEmbodiedCo2Kg: 5.3136,
      electricalEnergyKwh: 0.015,
      coolantVolumeL: 0.04,
      toolCount: 1,
    },
    ppi: {
      segmentCount: 8,
      cutSegmentCount: 5,
      rapidSegmentCount: 2,
      plungeSegmentCount: 1,
      toolIds: [1],
    },
    transformations: {
      peakMrrCm3Min: 18.5,
      avgMrrCm3Min: 11.2,
      peakCuttingPowerKw: 0.354,
      peakCuttingForceN: 80.6,
      peakSpindleTorqueNm: 0.483,
      estimatedRaUm: 0.85,
      maxToolWearFraction: 0.0024,
    },
    outputs: {
      cycleTimeSec: 22.5,
      cuttingTimeSec: 19.8,
      rapidTimeSec: 2.7,
      totalEnergyKwh: 0.015,
      activeCuttingEnergyKwh: 0.0029,
      idleAndSpindleEnergyKwh: 0.0121,
      scope2Co2Kg: 0.00579,
      swarfVolumeMm3: 36000,
      swarfMassKg: 0.0972,
      finalPartMassKg: 0.5508,
      removedVolumePct: 15.0,
      buyToFlyRatio: 1.176,
      unitCostUsd: 5.25,
      energyCostUsd: 0.0024,
      machineCostUsd: 0.5313,
      toolWearCostUsd: 0.1008,
      materialCostUsd: 4.212,
      coolantCostUsd: 0.24,
    },
    operations: [
      {
        opLabel: "T1 Rough Pocket",
        toolId: 1,
        toolDiameterMm: 12,
        cycleTimeSec: 22.5,
        cutTimeSec: 19.8,
        energyKwh: 0.015,
        co2Kg: 0.00579,
        removedVolumeMm3: 36000,
        peakCuttingForceN: 80.6,
        peakSpindleTorqueNm: 0.483,
        toolWearFraction: 0.0024,
        surfaceRoughnessRaUm: 0.85,
      },
    ],
    ...overrides,
  };
}

describe("SysML v2 NIST UMP (ASTM E3012) Verifier & Projector", () => {
  it("projects UMP results into valid SysML v2 textual notation that parses with zero syntax errors", () => {
    const ump = makeSampleUmp();
    const sysml = projectUmpToSysml2(ump, {
      maxEnergyKwh: 0.5,
      maxCo2Kg: 0.25,
      maxCycleTimeSec: 120,
      maxUnitCostUsd: 50,
      maxSwarfRatio: 0.8,
      maxToolWearFraction: 0.8,
      maxRaUm: 3.2,
    });

    assert.ok(sysml.includes("package MachiningUMP {"));
    assert.ok(sysml.includes("part inputs {"));
    assert.ok(sysml.includes("part ppi {"));
    assert.ok(sysml.includes("part outputs {"));
    assert.ok(sysml.includes("action op_1_T1_Rough_Pocket {"));
    assert.ok(sysml.includes("require constraint { energy_kWh <= 0.5 }"));
    assert.ok(sysml.includes("require constraint { co2_kg <= 0.25 }"));
    assert.ok(sysml.includes("require constraint { cycle_time_s <= 120 }"));
    assert.ok(sysml.includes("require constraint { unit_cost_usd <= 50 }"));
    assert.ok(sysml.includes("require constraint { removed_pct <= 80 }"));
    assert.ok(sysml.includes("require constraint { tool_wear <= 0.8 }"));
    assert.ok(sysml.includes("require constraint { ra_um <= 3.2 }"));

    const parser = getSysmlParser();
    assert.ok(parser, "Expected SysML v2 WASM GLR parser to be available");
    const tree = parser.parse(sysml);
    assert.ok(tree?.rootNode, "Expected non-null rootNode");
    const hasErr =
      typeof tree.rootNode.hasError === "function"
        ? tree.rootNode.hasError()
        : Boolean((tree.rootNode as { hasError?: boolean }).hasError);
    assert.ok(!hasErr, `Generated SysML v2 code should parse cleanly without syntax errors:\n${sysml}`);

    const report = verifySysml2UmpRequirements(sysml, ump);
    assert.equal(report.passed, true);
    assert.equal(report.passedCount, 7);
    assert.equal(report.failedCount, 0);
    assert.equal(report.items.length, 7);
    for (const item of report.items) {
      assert.equal(item.passed, true);
      assert.ok(item.marginPct > 0, `Expected positive margin for ${item.metric}, got ${item.marginPct}`);
    }
  });

  it("detects requirement violations with negative margins when UMP exceeds SysML v2 budgets", () => {
    const ump = makeSampleUmp();
    const customSysml = `
      package TightCNCRequirements {
        requirement <'REQ-E'> TightEnergy {
          require constraint { energy_kWh <= 0.01 }
        }
        requirement <'REQ-C'> TightCost {
          require constraint { unit_cost_usd <= 4.0 }
        }
        requirement <'REQ-Q'> SurfaceQuality {
          require constraint { ra_um <= 1.6 }
        }
      }
    `;

    const parser = getSysmlParser();
    assert.ok(parser);
    const tree = parser.parse(customSysml);
    const hasErr =
      typeof tree?.rootNode?.hasError === "function"
        ? tree.rootNode.hasError()
        : Boolean((tree?.rootNode as { hasError?: boolean } | undefined)?.hasError);
    assert.ok(!hasErr);

    const report = verifySysml2UmpRequirements(customSysml, ump, {
      maxCycleTimeSec: 15.0, // Not in SysML source -> falls back to defaultBudget and fails (22.5 > 15.0)
      maxRaUm: 0.5, // Already constrained in SysML source (1.6) -> SysML bound wins
    });

    assert.equal(report.passed, false);
    assert.equal(report.items.length, 4);

    const energyItem = report.items.find((i) => i.metric === "energy_kWh");
    assert.ok(energyItem);
    assert.equal(energyItem.requirementId, "REQ-E");
    assert.equal(energyItem.passed, false);
    assert.equal(energyItem.marginPct, -50);

    const costItem = report.items.find((i) => i.metric === "unit_cost_usd");
    assert.ok(costItem);
    assert.equal(costItem.passed, false);
    assert.ok(costItem.marginPct < 0);

    const raItem = report.items.find((i) => i.metric === "ra_um");
    assert.ok(raItem);
    assert.equal(raItem.limit, 1.6);
    assert.equal(raItem.passed, true);

    const cycleItem = report.items.find((i) => i.metric === "cycle_time_s");
    assert.ok(cycleItem);
    assert.equal(cycleItem.limit, 15.0);
    assert.equal(cycleItem.passed, false);
  });
});
