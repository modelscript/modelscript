// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { excellonToMachiningProgram, parseExcellon } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/excellon — Machining Adapter", () => {
  it("converts 01-pcb-vias/vias.drl to a MachiningProgram with drill tools and plunge/retract segments", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "01-pcb-vias", "vias.drl"), "utf-8");
    const program = parseExcellon(source, "vias.drl");
    const machining = excellonToMachiningProgram(program);

    assert.equal(machining.name, "vias");
    assert.equal(machining.format, "excellon");
    assert.equal(machining.units, "mm");

    assert.equal(Object.keys(machining.tools).length, 2);
    assert.equal(machining.tools[1]?.type, "drill");
    assert.equal(machining.tools[2]?.type, "drill");
    assert.ok(Math.abs((machining.tools[1]?.diameter ?? 0) - 0.015 * 25.4) < 1e-6);
    assert.ok(Math.abs((machining.tools[2]?.diameter ?? 0) - 0.035 * 25.4) < 1e-6);

    // 3 drill hits * (rapid + plunge + rapid retract) = 9 segments
    assert.equal(machining.segments.length, 9);
    assert.deepEqual(
      machining.segments.map((s) => s.kind),
      ["rapid", "plunge", "rapid", "rapid", "plunge", "rapid", "rapid", "plunge", "rapid"],
    );

    // First hit: X01250Y02500 -> (3.175 mm, 6.35 mm) with T01
    assert.equal(machining.segments[0]?.toolId, 1);
    assert.deepEqual(machining.segments[0]?.end, [3.175, 6.35, 2]);
    assert.deepEqual(machining.segments[1]?.start, [3.175, 6.35, 2]);
    assert.deepEqual(machining.segments[1]?.end, [3.175, 6.35, -1.6]);
    assert.deepEqual(machining.segments[2]?.start, [3.175, 6.35, -1.6]);
    assert.deepEqual(machining.segments[2]?.end, [3.175, 6.35, 2]);

    // Toolpath continuity
    for (let i = 1; i < machining.segments.length; i++) {
      assert.deepEqual(machining.segments[i]?.start, machining.segments[i - 1]?.end);
    }

    // PCB stock slab
    assert.equal(machining.stock.min[2], -1.6);
    assert.equal(machining.stock.max[2], 0);
    assert.ok(machining.stock.min[0] <= 0.05 * 25.4 - 4);
    assert.ok(machining.stock.max[0] >= 0.175 * 25.4 + 4);
    assert.ok(machining.stock.min[1] <= 0.05 * 25.4 - 4);
    assert.ok(machining.stock.max[1] >= 0.25 * 25.4 + 4);
  });

  it("converts 02-metric-slots/mount.xln including G85 slot cuts and custom options", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "02-metric-slots", "mount.xln"), "utf-8");
    const program = parseExcellon(source, "mount.xln");
    const machining = excellonToMachiningProgram(program, {
      boardThicknessMm: 2.0,
      safeZMm: 5.0,
      marginMm: 10,
    });

    assert.equal(machining.name, "mount");
    assert.equal(machining.format, "excellon");
    assert.equal(machining.units, "mm");
    assert.ok(Math.abs((machining.tools[1]?.diameter ?? 0) - 0.8) < 1e-6);
    assert.ok(Math.abs((machining.tools[2]?.diameter ?? 0) - 3.2) < 1e-6);

    // 1 hit (3 segments) + 1 slot (4 segments) = 7 segments
    assert.equal(machining.segments.length, 7);
    assert.deepEqual(
      machining.segments.map((s) => s.kind),
      ["rapid", "plunge", "rapid", "rapid", "plunge", "cut", "rapid"],
    );

    // Slot cut from (50, 50, -2) to (50, 80, -2) with T02
    const cutSeg = machining.segments[5];
    assert.ok(cutSeg);
    assert.equal(cutSeg.kind, "cut");
    assert.equal(cutSeg.toolId, 2);
    assert.deepEqual(cutSeg.start, [50, 50, -2.0]);
    assert.deepEqual(cutSeg.end, [50, 80, -2.0]);
    assert.deepEqual(machining.segments[6]?.end, [50, 80, 5.0]);

    // Stock slab with marginMm = 10 around hits/slots (50..100 in X, 50..150 in Y)
    assert.equal(machining.stock.min[2], -2.0);
    assert.equal(machining.stock.max[2], 0);
    assert.ok(Math.abs(machining.stock.min[0] - (50 - 1.6 - 10)) < 1e-6);
    assert.ok(Math.abs(machining.stock.min[1] - (50 - 1.6 - 10)) < 1e-6);
    assert.ok(Math.abs(machining.stock.max[0] - (100 + 0.4 + 10)) < 1e-6);
    assert.ok(Math.abs(machining.stock.max[1] - (150 + 0.4 + 10)) < 1e-6);
  });

  it("propagates feedRate/spindleSpeed and handles empty programs gracefully", () => {
    const withFeed = parseExcellon("M48\nMETRIC,TZ\nT01F120S24000C1.000\n%\nT01\nX010.000Y020.000\nM30\n", "feed.drl");
    const resFeed = excellonToMachiningProgram(withFeed);
    assert.equal(resFeed.segments[1]?.kind, "plunge");
    assert.equal(resFeed.segments[1]?.feedRate, 120);
    assert.equal(resFeed.segments[1]?.spindleRpm, 24000);

    const empty = parseExcellon("M48\nMETRIC,TZ\n%\nM30\n", "empty.drl");
    const resEmpty = excellonToMachiningProgram(empty);
    assert.equal(resEmpty.segments.length, 0);
    assert.ok(resEmpty.tools[1]);
    assert.equal(resEmpty.tools[1].type, "drill");
    assert.equal(resEmpty.stock.min[2], -1.6);
    assert.equal(resEmpty.stock.max[2], 0);
  });
});
