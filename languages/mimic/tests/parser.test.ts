// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { MimicErrorCode, parseMimic } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/mimic — Cleanroom Parser", () => {
  it("parses 01-van-der-pol/vanderpol.mim with MIDAS block cards and zero syntax errors", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-van-der-pol", "vanderpol.mim"), "utf8");
    const prog = parseMimic(src, "vanderpol.mim");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.title, "MIMIC VAN DER POL OSCILLATOR");
    assert.equal(prog.constants.length, 1);
    assert.equal(prog.constants[0]?.name, "MU");
    assert.equal(prog.constants[0]?.value, 1.5);

    assert.equal(prog.parameters.length, 2);
    assert.equal(prog.parameters[0]?.name, "X0");
    assert.equal(prog.parameters[0]?.value, 2.0);
    assert.equal(prog.parameters[1]?.name, "Y0");
    assert.equal(prog.parameters[1]?.value, 0.0);

    assert.equal(prog.equations.length, 8);
    assert.ok(prog.equations.some((e) => e.kind === "block" && e.target === "X" && e.opcode === "INT"));
    assert.ok(prog.equations.some((e) => e.kind === "block" && e.target === "Y" && e.opcode === "INT"));
    assert.deepEqual(prog.fin?.variable, "T");
    assert.equal(prog.fin?.limit, 20.0);
    assert.deepEqual(prog.outputs, [["T", "X", "Y"]]);
    assert.equal(prog.hasEnd, true);
  });

  it("parses 02-damped-spring/spring.mimic algebraic MIMIC expressions cleanly", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-damped-spring", "spring.mimic"), "utf8");
    const prog = parseMimic(src, "spring.mimic");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.title, "MIMIC DAMPED SPRING MASS");
    assert.equal(prog.constants.length, 3);
    assert.equal(prog.parameters.length, 2);
    assert.equal(prog.equations.length, 3);
    assert.equal(prog.equations[0]?.kind, "assignment");
    assert.equal(prog.equations[0]?.target, "XDD");
    assert.deepEqual(prog.headers, [["T", "X", "V"]]);
    assert.deepEqual(prog.outputs, [["T", "X", "V"]]);
    assert.equal(prog.fin?.limit, 10.0);
    assert.equal(prog.hasEnd, true);
  });

  it("recovers from malformed input and emits MIMIC1001 parseDiagnostics", () => {
    const bad = `
* BROKEN DECK
  CON(MU)
  X = (1.0 +
  END
`;
    const prog = parseMimic(bad, "broken.mim");
    assert.ok(prog.parseDiagnostics.length >= 2);
    assert.ok(prog.parseDiagnostics.every((d) => d.code === MimicErrorCode.SYNTAX_ERROR.id));
  });
});
