// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseSap } from "../src/parser/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/sap — Cleanroom Parser", () => {
  it("parses 01-cantilever-beam/cantilever.s2k with joints, frame, material, control, and comments", () => {
    const filePath = path.join(EXAMPLES_DIR, "01-cantilever-beam", "cantilever.s2k");
    const src = fs.readFileSync(filePath, "utf8");
    const program = parseSap(src, filePath);

    assert.strictEqual(program.format, "sap2000");
    assert.strictEqual(program.hasEndTableData, true);
    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.comments.length, 1);
    assert.strictEqual(program.control.programName, "SAP2000");
    assert.strictEqual(program.control.currUnits, "KN, m, C");

    assert.strictEqual(program.tables.length, 4);
    assert.strictEqual(program.joints.length, 2);
    assert.strictEqual(program.joints[0]?.id, "1");
    assert.strictEqual(program.joints[0]?.x, 0);
    assert.strictEqual(program.joints[1]?.id, "2");
    assert.strictEqual(program.joints[1]?.x, 5);

    assert.strictEqual(program.frames.length, 1);
    assert.strictEqual(program.frames[0]?.id, "1");
    assert.strictEqual(program.frames[0]?.jointI, "1");
    assert.strictEqual(program.frames[0]?.jointJ, "2");

    assert.strictEqual(program.materials.length, 1);
    assert.strictEqual(program.materials[0]?.name, "STEEL");
    assert.strictEqual(program.materials[0]?.e1, 2.0e8);
    assert.strictEqual(program.materials[0]?.u12, 0.3);
  });

  it("parses 02-two-story-frame/frame.sap portal frame connectivity", () => {
    const filePath = path.join(EXAMPLES_DIR, "02-two-story-frame", "frame.sap");
    const src = fs.readFileSync(filePath, "utf8");
    const program = parseSap(src, filePath);

    assert.strictEqual(program.hasEndTableData, true);
    assert.strictEqual(program.parseDiagnostics.length, 0);
    assert.strictEqual(program.joints.length, 4);
    assert.strictEqual(program.joints[2]?.x, 6);
    assert.strictEqual(program.joints[2]?.z, 3.5);
    assert.strictEqual(program.frames.length, 3);
    assert.strictEqual(program.frames[1]?.jointI, "2");
    assert.strictEqual(program.frames[1]?.jointJ, "3");
  });

  it("parses classic UC Berkeley SAP IV headers and line continuations", () => {
    const src = [
      "HEADING UC BERKELEY SAP IV CANTILEVER",
      "MASTER 2 1 1",
      'TABLE:  "LOAD PATTERNS"',
      "   LoadPat=DEAD _",
      "   DesignType=Dead   SelfWtMultiplier=1.0",
      "END TABLE DATA",
    ].join("\n");

    const program = parseSap(src, "classic.sap4");
    assert.strictEqual(program.format, "mixed");
    assert.strictEqual(program.control.heading, "UC BERKELEY SAP IV CANTILEVER");
    assert.strictEqual(program.classicCards.length, 2);
    assert.strictEqual(program.loadPatterns.length, 1);
    assert.strictEqual(program.loadPatterns[0]?.name, "DEAD");
    assert.strictEqual(program.loadPatterns[0]?.selfWtMultiplier, 1.0);
  });
});
