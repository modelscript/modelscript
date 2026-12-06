// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { decodeExcellonCoordinate, parseExcellon } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/excellon — Cleanroom Parser", () => {
  it("parses 01-pcb-vias/vias.drl (INCH, TZ, FMAT,2, tools, and drill hits)", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "01-pcb-vias", "vias.drl"), "utf-8");
    const program = parseExcellon(source, "vias.drl");

    assert.equal(program.name, "vias");
    assert.equal(program.hasHeaderStart, true);
    assert.equal(program.hasHeaderEnd, true);
    assert.equal(program.hasProgramEnd, true);
    assert.equal(program.unit, "INCH");
    assert.equal(program.zeroSuppression, "TZ");
    assert.equal(program.fmatVersion, 2);
    assert.equal(program.coordMode, "ABSOLUTE");
    assert.equal(program.parseDiagnostics.length, 0);

    assert.equal(program.tools.size, 2);
    const t01 = program.tools.get(1);
    const t02 = program.tools.get(2);
    assert.ok(t01 && t02);
    assert.equal(t01.name, "T01");
    assert.ok(Math.abs(t01.diameter - 0.015) < 1e-9);
    assert.ok(Math.abs(t01.diameterMm - 0.015 * 25.4) < 1e-6);
    assert.ok(Math.abs(t02.diameter - 0.035) < 1e-9);

    assert.equal(program.hits.length, 3);
    assert.equal(program.slots.length, 0);
    assert.equal(program.comments.length, 1);
    assert.equal(program.comments[0]?.text, "Excellon NC Drill File");

    // X01250Y02500 -> (0.125 in, 0.250 in) = (3.175 mm, 6.350 mm)
    assert.ok(Math.abs((program.hits[0]?.x ?? 0) - 0.125) < 1e-9);
    assert.ok(Math.abs((program.hits[0]?.y ?? 0) - 0.25) < 1e-9);
    assert.ok(Math.abs(program.boundingBox.minXMm - 0.05 * 25.4) < 1e-6);
    assert.ok(Math.abs(program.boundingBox.maxXMm - 0.175 * 25.4) < 1e-6);
    assert.ok(Math.abs(program.boundingBox.minYMm - 0.05 * 25.4) < 1e-6);
    assert.ok(Math.abs(program.boundingBox.maxYMm - 0.25 * 25.4) < 1e-6);
  });

  it("parses 02-metric-slots/mount.xln (METRIC, LZ, G85 slot)", () => {
    const source = fs.readFileSync(path.join(EXAMPLES_DIR, "02-metric-slots", "mount.xln"), "utf-8");
    const program = parseExcellon(source, "mount.xln");

    assert.equal(program.name, "mount");
    assert.equal(program.unit, "METRIC");
    assert.equal(program.zeroSuppression, "LZ");
    assert.equal(program.tools.size, 2);
    assert.equal(program.hits.length, 1);
    assert.equal(program.slots.length, 1);
    assert.equal(program.parseDiagnostics.length, 0);

    const slot = program.slots[0];
    assert.ok(slot);
    assert.equal(slot.toolNumber, 2);
    assert.ok(Math.abs(slot.startXMm - 50) < 1e-6);
    assert.ok(Math.abs(slot.startYMm - 50) < 1e-6);
    assert.ok(Math.abs(slot.endXMm - 50) < 1e-6);
    assert.ok(Math.abs(slot.endYMm - 80) < 1e-6);
    assert.ok(Math.abs(slot.lengthMm - 30) < 1e-6);
  });

  it("decodes coordinates across TZ, LZ, and explicit decimals and records parse diagnostics", () => {
    assert.ok(Math.abs(decodeExcellonCoordinate("01250", "INCH", "TZ") - 0.125) < 1e-9);
    assert.ok(Math.abs(decodeExcellonCoordinate("10000", "METRIC", "LZ") - 100) < 1e-9);
    assert.ok(Math.abs(decodeExcellonCoordinate("1.375", "INCH", "TZ") - 1.375) < 1e-9);

    const broken = parseExcellon("M48\nINCH,TZ\n%\nT01\nBADCMD123\nM30\n", "broken.drl");
    assert.equal(broken.parseDiagnostics.length, 1);
    assert.equal(broken.parseDiagnostics[0]?.raw, "BADCMD123");
  });
});
