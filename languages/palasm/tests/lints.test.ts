// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { lintPalasm, PalasmErrorCode, parsePalasm } from "../src/index.js";

describe("@modelscript/palasm — Static Analysis & Lints", () => {
  it("reports zero errors and zero warnings on valid PALASM and ABEL examples", () => {
    const decoder = `; PALASM2 Address Decoder for PAL16L8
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
    const counter = `MODULE counter2
TITLE '2-bit synchronous counter'
CLK, RST PIN 1, 2;
Q0, Q1 PIN 19, 18 ISTYPE 'reg';
EQUATIONS
Q0 := !RST & !Q0;
Q1 := !RST & (Q1 $ Q0);
END
`;

    assert.equal(lintPalasm(parsePalasm(decoder, "decoder.pal")).length, 0);
    assert.equal(lintPalasm(parsePalasm(counter, "counter.abl")).length, 0);
  });

  it("detects syntax errors (PAL1001), duplicate symbols (PAL2001), and undefined signals (PAL2002)", () => {
    const src = `CHIP BAD PAL16L8
PIN 1 A0
PIN 2 A0
EQUATIONS
Y = A0 *
`;
    const diags = lintPalasm(src);
    assert.ok(diags.some((d) => d.id === PalasmErrorCode.SYNTAX_ERROR.id));
    assert.ok(diags.some((d) => d.id === PalasmErrorCode.DUPLICATE_SYMBOL.id));
    assert.ok(diags.some((d) => d.id === PalasmErrorCode.UNDEFINED_SIGNAL.id));
  });

  it("detects duplicate pin numbers (PAL3001), invalid pin numbers (PAL3002), and reg/com mismatch (PAL3003)", () => {
    const src = `MODULE badpins
A PIN 1;
B PIN 1;
C PIN -2;
Y PIN 19 ISTYPE 'com';
EQUATIONS
Y := A & B;
END
`;
    const diags = lintPalasm(parsePalasm(src, "badpins.abl"));
    assert.ok(diags.some((d) => d.id === PalasmErrorCode.DUPLICATE_PIN_NUMBER.id));
    assert.ok(diags.some((d) => d.id === PalasmErrorCode.INVALID_PIN_NUMBER.id));
    assert.ok(diags.some((d) => d.id === PalasmErrorCode.REGISTERED_COMBINATORIAL_MISMATCH.id));
  });

  it("detects missing END in ABEL (PAL4001) and empty designs (PAL4002)", () => {
    const noEndAbel = `MODULE empty_mod
A PIN 1;
`;
    const diags = lintPalasm(parsePalasm(noEndAbel, "empty.abl"));
    assert.ok(diags.some((d) => d.id === PalasmErrorCode.MISSING_END.id));
    assert.ok(diags.some((d) => d.id === PalasmErrorCode.NO_EQUATIONS.id));
  });
});
