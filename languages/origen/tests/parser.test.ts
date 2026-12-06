// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { OrigenErrorCode, parseOrigen } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/origen — Cleanroom Deck Parser", () => {
  it("parses 01-u235-burnup/u235.ori with LIB, INP, IRP, DEC, OUT, END, and ZAI nuclides", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-u235-burnup", "u235.ori"), "utf8");
    const prog = parseOrigen(src, "u235.ori");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.title, "U-235 PWR Burnup and 10-Year Decay");
    assert.equal(prog.basis, "1.0 Metric Ton Initial Heavy Metal");
    assert.equal(prog.nuclides.length, 2);
    assert.equal(prog.nuclides[0]?.zai, 922350);
    assert.equal(prog.nuclides[0]?.name, "U-235");
    assert.equal(prog.nuclides[0]?.amount, 35000.0);
    assert.equal(prog.nuclides[1]?.zai, 922380);
    assert.equal(prog.nuclides[1]?.name, "U-238");
    assert.equal(prog.nuclides[1]?.amount, 965000.0);

    assert.equal(prog.irradiationSteps.length, 1);
    assert.equal(prog.irradiationSteps[0]?.time, 300.0);
    assert.equal(prog.irradiationSteps[0]?.powerOrFlux, 37.5);
    assert.equal(prog.decaySteps.length, 1);
    assert.equal(prog.decaySteps[0]?.time, 3650.0);
    assert.equal(prog.equations.length, 2);
    assert.equal(prog.hasOut, true);
    assert.equal(prog.hasEnd, true);
  });

  it("parses 02-co60-decay/co60.o2 and computes Co-60 Bateman decay constant", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-co60-decay", "co60.o2"), "utf8");
    const prog = parseOrigen(src, "co60.o2");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.title, "Co-60 Isotope Decay");
    assert.equal(prog.nuclides.length, 1);
    assert.equal(prog.nuclides[0]?.zai, 270600);
    assert.equal(prog.nuclides[0]?.name, "Co-60");
    assert.equal(prog.nuclides[0]?.amount, 100.0);
    assert.equal(prog.decaySteps.length, 1);
    assert.equal(prog.decaySteps[0]?.time, 1925.0);
    assert.equal(prog.equations.length, 1);
    assert.ok((prog.equations[0]?.decayConstant ?? 0) > 3e-4);
    assert.equal(prog.hasOut, true);
    assert.equal(prog.hasEnd, true);
  });

  it("recovers from malformed deck cards and emits ORI1001 parseDiagnostics", () => {
    const bad = `
* Comment line
TIT  Broken Deck
LIB  0 1 ABC
922350
UNKNOWN_CARD 1 2
END
`;
    const prog = parseOrigen(bad, "broken.ori");
    assert.equal(prog.comments.length, 1);
    assert.equal(prog.parseDiagnostics.length, 3);
    assert.ok(prog.parseDiagnostics.every((d) => d.code === OrigenErrorCode.SYNTAX_ERROR.id));
  });
});
