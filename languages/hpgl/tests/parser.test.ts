// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseHpgl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/hpgl — Cleanroom Parser & Kinematic Analyzer", () => {
  it("parses 01-plotter-box/box.hpgl and computes pen travel and coordinate bounds", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "01-plotter-box", "box.hpgl"), "utf-8");
    const program = parseHpgl(source, "box.hpgl");

    assert.equal(program.name, "box");
    assert.equal(program.parseDiagnostics.length, 0);
    assert.equal(program.hasInitialize, true);
    assert.equal(program.hasPageAdvance, true);
    assert.equal(program.stats.commandCount, 8);
    assert.deepEqual(program.pens, [1]);
    assert.equal(program.stats.circleCount, 1);
    assert.equal(program.stats.bounds.hasGeometry, true);
    assert.equal(program.stats.bounds.minX, 0);
    assert.equal(program.stats.bounds.maxX, 1000);
    assert.equal(program.stats.bounds.minY, 0);
    assert.equal(program.stats.bounds.maxY, 1000);

    const expectedPenDown = 4000 + 2 * Math.PI * 250;
    const expectedPenUp = Math.hypot(500, 500);
    assert.ok(Math.abs(program.stats.penDownDistance - expectedPenDown) < 1e-6);
    assert.ok(Math.abs(program.stats.penUpDistance - expectedPenUp) < 1e-6);
  });

  it("parses 02-bode-grid/bode.plt with scaling, input window, velocity, and label text", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "02-bode-grid", "bode.plt"), "utf-8");
    const program = parseHpgl(source, "bode.plt");

    assert.equal(program.name, "bode");
    assert.equal(program.parseDiagnostics.length, 0);
    assert.equal(program.hasInitialize, true);
    assert.equal(program.velocity, 10);
    assert.deepEqual(program.pens, [2]);
    assert.ok(program.inputWindow);
    assert.equal(program.inputWindow.p2x, 10000);
    assert.equal(program.inputWindow.p2y, 7500);
    assert.ok(program.scaling);
    assert.equal(program.scaling.xmin, 0);
    assert.equal(program.scaling.xmax, 100);
    assert.equal(program.scaling.ymin, -60);
    assert.equal(program.scaling.ymax, 20);
    assert.equal(program.stats.labelCount, 1);

    const lbCmd = program.commands.find((c) => c.mnemonic === "LB");
    assert.ok(lbCmd);
    assert.equal(lbCmd.labelText, "GAIN (dB)");

    assert.equal(program.stats.bounds.minX, 0);
    assert.equal(program.stats.bounds.maxX, 100);
    assert.equal(program.stats.bounds.minY, -60);
    assert.equal(program.stats.bounds.maxY, 20);
  });
});
