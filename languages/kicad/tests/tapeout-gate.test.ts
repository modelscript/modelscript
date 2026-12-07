// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { addFootprintsToKiCadBoard, connectKiCadNets, createEmptyKiCadBoard } from "../src/board-builder.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";
import { runFirstSpinTapeoutGate, scoreBoardForRlvrDfmReward } from "../src/tapeout-gate.js";

function insertSegmentsIntoBoard(kicadSexpr: string, segmentLines: readonly string[]): string {
  const idx = kicadSexpr.lastIndexOf(")");
  assert.ok(idx > 0, "Expected closing parenthesis in .kicad_pcb");
  return `${kicadSexpr.slice(0, idx)}${segmentLines.join("\n")}\n)\n`;
}

function buildCleanBoardSexpr(): string {
  const empty = createEmptyKiCadBoard({
    widthMm: 60,
    heightMm: 50,
    layers: 2,
    thicknessMm: 1.6,
    boardName: "CleanFirstSpinBoard",
  });

  const withParts = addFootprintsToKiCadBoard(empty, [
    {
      refDes: "U1",
      footprint: "SOIC-8",
      value: "STM32G431CBU6",
      mpn: "STM32G431CBU6",
      xMm: 22,
      yMm: 25,
      pinCount: 8,
    },
    {
      refDes: "C1",
      footprint: "0603",
      value: "100nF",
      mpn: "CL10B104KB8NNNC",
      xMm: 12,
      yMm: 25,
    },
    {
      refDes: "R1",
      footprint: "0603",
      value: "10k",
      mpn: "RC0603FR-0710KL",
      xMm: 34,
      yMm: 16,
    },
    {
      refDes: "R2",
      footprint: "0603",
      value: "4.7k",
      mpn: "RC0603FR-074K7L",
      xMm: 34,
      yMm: 25,
    },
    {
      refDes: "R3",
      footprint: "0603",
      value: "4.7k",
      mpn: "RC0603FR-074K7L",
      xMm: 34,
      yMm: 34,
    },
  ]);

  const wired = connectKiCadNets(withParts.kicadSexpr, [
    { netName: "VCC", pins: ["U1.1", "C1.1", "R1.1", "R2.1", "R3.1"] },
    { netName: "GND", pins: ["U1.2", "C1.2"] },
    { netName: "NRST", pins: ["U1.3", "R1.2"] },
    { netName: "SDA", pins: ["U1.4", "R2.2"] },
    { netName: "SCL", pins: ["U1.5", "R3.2"] },
    { netName: "SIG_A", pins: ["U1.6"] },
    { netName: "SIG_B", pins: ["U1.7"] },
    { netName: "SIG_C", pins: ["U1.8"] },
  ]);

  const board = parseKiCadBoard(wired.kicadSexpr);
  const netId = (name: string) => board.nets.find((n) => n.name === name)?.id ?? 0;

  // Wide power trace (0.6mm) on VCC and standard signal trace (0.25mm) well spaced apart
  return insertSegmentsIntoBoard(wired.kicadSexpr, [
    `  (segment (start 12 10) (end 48 10) (width 0.6) (layer "F.Cu") (net ${netId("VCC")}))`,
    `  (segment (start 12 40) (end 48 40) (width 0.25) (layer "F.Cu") (net ${netId("SDA")}))`,
  ]);
}

function buildDefectiveBoardSexpr(): string {
  const empty = createEmptyKiCadBoard({
    widthMm: 60,
    heightMm: 50,
    layers: 2,
    thicknessMm: 1.6,
    boardName: "DefectiveBoard",
  });

  const withParts = addFootprintsToKiCadBoard(empty, [
    {
      refDes: "U1",
      footprint: "SOIC-8",
      value: "STM32G431CBU6",
      mpn: "STM32G431CBU6",
      xMm: 22,
      yMm: 25,
      pinCount: 8,
    },
    {
      refDes: "C1",
      footprint: "0603",
      value: "100nF",
      mpn: "CL10B104KB8NNNC",
      xMm: 12,
      yMm: 25,
    },
    {
      refDes: "R1",
      footprint: "0603",
      value: "10k",
      mpn: "RC0603FR-0710KL",
      xMm: 34,
      yMm: 16,
    },
  ]);

  const wired = connectKiCadNets(withParts.kicadSexpr, [
    { netName: "VCC", pins: ["U1.1", "C1.1", "R1.1"] },
    { netName: "GND", pins: ["U1.2", "C1.2"] },
    { netName: "NRST", pins: ["U1.3", "R1.2"] },
  ]);

  const board = parseKiCadBoard(wired.kicadSexpr);
  const vccNetId = board.nets.find((n) => n.name === "VCC")?.id ?? 0;

  // 0.08 mm trace violates jlcpcb-standard-2l min trace width (0.127 mm) and triggers thermal overload at 3.5 A
  return insertSegmentsIntoBoard(wired.kicadSexpr, [
    `  (segment (start 12 10) (end 48 10) (width 0.08) (layer "F.Cu") (net ${vccNetId}))`,
  ]);
}

describe("@modelscript/kicad — Unified First-Spin-Right Tapeout Gate & RLVR DFM Reward", () => {
  it("passes all 6 gates on a clean board with high overallScore and readyForTapeout === true", async () => {
    const cleanPcb = buildCleanBoardSexpr();

    const report = await runFirstSpinTapeoutGate({
      kicadPcb: cleanPcb,
      fabProfileId: "jlcpcb-standard-2l",
      enclosureInnerHeightMm: 10,
      enclosureClearanceMm: 1.0,
    });

    assert.equal(report.fabProfileId, "jlcpcb-standard-2l");
    assert.equal(report.readyForTapeout, true, `Unexpected critical blockers: ${JSON.stringify(report.blockers)}`);
    assert.ok(report.overallScore >= 85, `Expected high overallScore >= 85, got ${report.overallScore}`);

    assert.equal(report.gates.dfm.passed, true);
    assert.equal(report.gates.dfm.errorCount, 0);
    assert.equal(report.gates.cam.enabled, true);
    assert.equal(report.gates.cam.passed, true);
    assert.ok(report.gates.cam.report !== undefined);
    assert.ok(report.gates.dfsc.score >= 80);
    assert.equal(report.gates.physicsThermal.passed, true);
    assert.deepEqual(report.gates.physicsThermal.overloadedNets, []);
    assert.equal(report.gates.enclosure3d.passed, true);
    assert.deepEqual(report.gates.enclosure3d.collidingComponents, []);
    assert.ok(report.gates.enclosure3d.enclosureBoundsMm !== undefined);
    assert.equal(report.gates.designReview.passed, true);
    assert.equal(report.gates.designReview.criticalCount, 0);
  });

  it("rejects a defective board across dfm, physics_thermal, and enclosure_3d domains", async () => {
    const defectivePcb = buildDefectiveBoardSexpr();

    const report = await runFirstSpinTapeoutGate({
      kicadPcb: defectivePcb,
      fabProfileId: "jlcpcb-standard-2l",
      netCurrentsA: { VCC: 3.5 },
      componentHeightsMm: { U1: 12 },
      enclosureInnerHeightMm: 8,
      enclosureClearanceMm: 1.0,
    });

    assert.equal(report.readyForTapeout, false);
    assert.equal(report.gates.dfm.passed, false);
    assert.ok(report.gates.dfm.errorCount > 0);
    assert.equal(report.gates.physicsThermal.passed, false);
    assert.ok(report.gates.physicsThermal.overloadedNets.includes("VCC"));
    assert.ok(report.gates.physicsThermal.maxPredictedTempRiseC > 10);
    assert.equal(report.gates.enclosure3d.passed, false);
    assert.ok(report.gates.enclosure3d.collidingComponents.includes("U1"));

    const criticalDomains = new Set(report.blockers.filter((b) => b.severity === "critical").map((b) => b.domain));
    assert.ok(criticalDomains.has("dfm"), "Expected critical blocker in dfm domain");
    assert.ok(criticalDomains.has("physics_thermal"), "Expected critical blocker in physics_thermal domain");
    assert.ok(criticalDomains.has("enclosure_3d"), "Expected critical blocker in enclosure_3d domain");
  });

  it("strictly ranks the clean board higher than the defective board in scoreBoardForRlvrDfmReward", () => {
    const cleanBoard = parseKiCadBoard(buildCleanBoardSexpr());
    const defectiveBoard = parseKiCadBoard(buildDefectiveBoardSexpr());

    const cleanReward = scoreBoardForRlvrDfmReward(cleanBoard, "jlcpcb-standard-2l");
    const defectiveReward = scoreBoardForRlvrDfmReward(defectiveBoard, "jlcpcb-standard-2l");

    assert.ok(cleanReward.reward >= 0 && cleanReward.reward <= 1);
    assert.ok(defectiveReward.reward >= 0 && defectiveReward.reward <= 1);
    assert.ok(
      cleanReward.reward > defectiveReward.reward,
      `Expected clean reward (${cleanReward.reward}) > defective reward (${defectiveReward.reward})`,
    );
    assert.equal(cleanReward.errorCount, 0);
    assert.equal(cleanReward.zeroErrorBonus, 0.25);
    assert.ok(defectiveReward.errorCount > 0);
    assert.equal(defectiveReward.zeroErrorBonus, 0);
    assert.equal(defectiveReward.estimatedTier, "hdi");
    assert.equal(defectiveReward.costTierPenalty, 0.1);
  });
});
