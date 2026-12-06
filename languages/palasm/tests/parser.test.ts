// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parsePalasm } from "../src/index.js";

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

const CUPL_AND_FSM = `/* CUPL & ABEL state diagram test */
MODULE fsm_ctrl
Q0, Q1 PIN 19, 18 ISTYPE 'reg';
IN0 PIN 2;
STATE_DIAGRAM Q0
STATE S0:
  IF IN0 THEN S1 ELSE S0;
STATE S1:
  GOTO S0;
END
`;

describe("@modelscript/palasm — Cleanroom Parser", () => {
  it("parses PALASM2 CHIP, PIN, and active-low combinational equations", () => {
    const prog = parsePalasm(DECODER_PAL, "decoder.pal");
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.dialect, "palasm");
    assert.equal(prog.moduleName, "DECODER");
    assert.equal(prog.device, "PAL16L8");
    assert.equal(prog.hasEquationsSection, true);
    assert.equal(prog.pins.length, 5);

    const csRam = prog.pins.find((p) => p.name === "CS_RAM");
    assert.ok(csRam);
    assert.equal(csRam.pinNumber, 19);
    assert.equal(csRam.activeLow, true);
    assert.equal(csRam.direction, "output");
    assert.equal(csRam.mode, "combinatorial");

    assert.equal(prog.equations.length, 2);
    assert.equal(prog.equations[0]?.target, "CS_RAM");
    assert.equal(prog.equations[0]?.targetInverted, true);
    assert.equal(prog.equations[0]?.registered, false);
  });

  it("parses ABEL MODULE, TITLE, comma-separated PIN ISTYPE, and registered equations", () => {
    const prog = parsePalasm(COUNTER_ABL, "counter.abl");
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.dialect, "abel");
    assert.equal(prog.moduleName, "counter2");
    assert.equal(prog.title, "2-bit synchronous counter");
    assert.equal(prog.hasEnd, true);
    assert.equal(prog.pins.length, 4);

    const clk = prog.pins.find((p) => p.name === "CLK");
    assert.ok(clk);
    assert.equal(clk.pinNumber, 1);
    assert.equal(clk.direction, "input");

    const q1 = prog.pins.find((p) => p.name === "Q1");
    assert.ok(q1);
    assert.equal(q1.pinNumber, 18);
    assert.equal(q1.direction, "output");
    assert.equal(q1.mode, "registered");

    assert.equal(prog.equations.length, 2);
    assert.equal(prog.equations[0]?.registered, true);
    assert.equal(prog.equations[1]?.target, "Q1");
    assert.equal(prog.equations[1]?.expr.kind, "binary");
  });

  it("parses CUPL block comments and ABEL STATE_DIAGRAM transitions", () => {
    const prog = parsePalasm(CUPL_AND_FSM, "fsm.abl");
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.stateMachines.length, 1);
    const sm = prog.stateMachines[0]!;
    assert.equal(sm.stateVar, "Q0");
    assert.deepEqual(sm.states, ["S0", "S1"]);
    assert.equal(sm.transitions.length, 3);
  });
});
