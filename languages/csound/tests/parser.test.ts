// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseCsound } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/csound — Orchestra, Score & CSD Parser", () => {
  it("parses 01-sine-synth/sine.orc headers, instrument, and opcodes", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-sine-synth", "sine.orc"), "utf8");
    const prog = parseCsound(src, "sine.orc");

    assert.equal(prog.format, "orc");
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.headers.length, 4);
    assert.equal(prog.headers[0]!.name, "sr");
    assert.equal(prog.headers[0]!.value, 44100);
    assert.equal(prog.headers[1]!.name, "kr");
    assert.equal(prog.headers[1]!.value, 4410);
    assert.equal(prog.headers[2]!.name, "ksmps");
    assert.equal(prog.headers[2]!.value, 10);
    assert.equal(prog.headers[3]!.name, "nchnls");
    assert.equal(prog.headers[3]!.value, 1);

    assert.equal(prog.instruments.length, 1);
    const instr1 = prog.instruments[0]!;
    assert.equal(instr1.id, "1");
    assert.equal(instr1.numericId, 1);
    assert.equal(instr1.statements.length, 5);

    const oscilStmt = instr1.statements[3]!;
    assert.equal(oscilStmt.kind, "opcode");
    if (oscilStmt.kind === "opcode") {
      assert.equal(oscilStmt.opcode, "oscil");
      assert.deepEqual(oscilStmt.targets, ["asig"]);
      assert.equal(oscilStmt.args.length, 3);
    }
  });

  it("parses 02-melody-score/melody.sco function tables, tempo, notes, and end card", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-melody-score", "melody.sco"), "utf8");
    const prog = parseCsound(src, "melody.sco");

    assert.equal(prog.format, "sco");
    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.scoreStatements.length, 6);
    assert.equal(prog.scoreStatements[0]!.opcode, "f");
    assert.deepEqual(prog.scoreStatements[0]!.pfields, [1, 0, 4096, 10, 1]);
    assert.equal(prog.scoreStatements[1]!.opcode, "t");
    assert.deepEqual(prog.scoreStatements[1]!.pfields, [0, 120]);
    assert.equal(prog.scoreStatements[2]!.opcode, "i");
    assert.equal(prog.scoreStatements[5]!.opcode, "e");
  });

  it("parses unified .csd files with <CsoundSynthesizer>, <CsInstruments>, and <CsScore>", () => {
    const csd = `<CsoundSynthesizer>
<CsOptions>
-odac
</CsOptions>
<CsInstruments>
sr = 48000
ksmps = 32
nchnls = 2
0dbfs = 1
instr 2
  aout poscil 0.5, 440
  outs aout, aout
endin
</CsInstruments>
<CsScore>
i 2 0 1
e
</CsScore>
</CsoundSynthesizer>
`;
    const prog = parseCsound(csd, "synth.csd");
    assert.equal(prog.format, "csd");
    assert.equal(prog.hasCsoundSynthesizerTag, true);
    assert.equal(prog.hasCsInstrumentsTag, true);
    assert.equal(prog.hasCsScoreTag, true);
    assert.equal(prog.headers.length, 4);
    assert.equal(prog.instruments.length, 1);
    assert.equal(prog.scoreStatements.length, 2);
  });
});
