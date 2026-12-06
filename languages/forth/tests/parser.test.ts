// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseForth } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/forth — Cleanroom Forth Parser", () => {
  it("parses 01-telescope-stepper/slew.fth constants, variables, colon words, and comments", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-telescope-stepper/slew.fth"), "utf-8");
    const prog = parseForth(src, "slew.fth");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.constants.length, 2);
    assert.equal(prog.constants[0]?.name, "MAX-RATE");
    assert.equal(prog.constants[0]?.value, 1000);
    assert.equal(prog.constants[1]?.name, "GAIN");
    assert.equal(prog.constants[1]?.value, 25);

    assert.equal(prog.variables.length, 2);
    assert.equal(prog.variables[0]?.name, "TARGET-AZ");
    assert.equal(prog.variables[1]?.name, "CURR-AZ");

    assert.equal(prog.words.length, 2);
    assert.equal(prog.words[0]?.name, "ERR-AZ");
    assert.deepEqual(prog.words[0]?.inputs, []);
    assert.deepEqual(prog.words[0]?.outputs, ["n"]);
    assert.equal(prog.words[1]?.name, "SLEW-STEP");
    assert.ok(prog.comments.some((c) => c.kind === "line"));
  });

  it("parses 02-pid-loop/pid.4th stack comments and PI word body", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-pid-loop/pid.4th"), "utf-8");
    const prog = parseForth(src, "pid.4th");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.constants.length, 2);
    assert.equal(prog.variables.length, 1);
    assert.equal(prog.words.length, 1);

    const pidWord = prog.words[0];
    assert.ok(pidWord);
    assert.equal(pidWord.name, "PID-OUT");
    assert.equal(pidWord.stackEffect, "( err -- u )");
    assert.deepEqual(pidWord.inputs, ["err"]);
    assert.deepEqual(pidWord.outputs, ["u"]);
    assert.ok(pidWord.body.length > 0);
  });

  it("records parse diagnostics on unterminated colon definitions and comments", () => {
    const broken = ": BROKEN ( unclosed comment\n10 20 +";
    const prog = parseForth(broken, "broken.fth");
    assert.ok(prog.parseDiagnostics.length >= 1);
  });
});
