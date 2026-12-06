// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lowerPalasmToDae, parsePalasm } from "../src/index.js";

const DECODER_PAL = `; PALASM2 Address Decoder for PAL16L8
CHIP DECODER PAL16L8
PIN 1 A15
PIN 2 A14
PIN 3 A13
PIN 19 /CS_RAM
PIN 18 /CS_ROM
EQUATIONS
/CS_RAM = A15 * /A14
/CS_ROM = /A15 * /A14 * /A13
`;

const COUNTER_ABL = `MODULE counter2
TITLE '2-bit synchronous counter'
CLK, RST PIN 1, 2;
Q0, Q1 PIN 19, 18 ISTYPE 'reg';
EQUATIONS
Q0 := !RST & !Q0;
Q1 := !RST & (Q1 $ Q0);
END
`;

describe("@modelscript/palasm — DAE Arena Lowering", () => {
  it("lowers combinational PALASM2 pins and Boolean equations into DAEBuilder", () => {
    const program = parsePalasm(DECODER_PAL, "decoder.pal");
    const result = lowerPalasmToDae(program, new DAEBuilder());

    assert.ok(result.dae.getVarCount() > 0, "Expected variables in DAEBuilder");
    assert.equal(result.dae.getVarCount(), 5);
    assert.equal(result.equationCount, 2);
    assert.equal(result.dae.getEqCount(), 2);
    assert.equal(result.stateVarIndices.length, 0);
    assert.ok(result.variableMap.has("A15"));
    assert.ok(result.variableMap.has("CS_RAM"));
    assert.ok(result.variableMap.has("CS_ROM"));
  });

  it("lowers registered ABEL equations and XOR logic into DAEBuilder state variables", () => {
    const result = lowerPalasmToDae(COUNTER_ABL);

    assert.ok(result.dae.getVarCount() > 0);
    assert.equal(result.dae.getVarCount(), 4);
    assert.equal(result.equationCount, 2);
    assert.equal(result.dae.getEqCount(), 2);
    assert.equal(result.stateVarIndices.length, 2);
    assert.ok(result.variableMap.has("CLK"));
    assert.ok(result.variableMap.has("RST"));
    assert.ok(result.variableMap.has("Q0"));
    assert.ok(result.variableMap.has("Q1"));
  });
});
