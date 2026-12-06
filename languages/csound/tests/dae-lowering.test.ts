// SPDX-License-Identifier: AGPL-3.0-or-later

import { DAEBuilder } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lowerCsoundToDae, parseCsound } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/csound — Direct DAEBuilder Arena Lowering", () => {
  it("lowers 01-sine-synth/sine.orc into DAEBuilder with sr/kr/ksmps and oscillator phase state", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-sine-synth", "sine.orc"), "utf8");
    const prog = parseCsound(src, "sine.orc");
    const dae = new DAEBuilder(undefined, prog.title);
    const res = lowerCsoundToDae(prog, dae);

    assert.ok(dae.getVarCount() > 0, "Expected variables populated in DAEBuilder");
    assert.ok(res.parameterIndices.length >= 4, "Expected SR, KR, KSMPS, INSTR_COUNT parameters");
    assert.ok(res.stateVarIndices.length >= 1, "Expected continuous oscillator phase state");
    assert.ok(res.equationCount >= 6, "Expected assignment, oscillator state, and output equations");
    assert.equal(dae.getEqCount(), res.equationCount);

    assert.ok(res.variableMap.has("SR"));
    assert.ok(res.variableMap.has("KR"));
    assert.ok(res.variableMap.has("KSMPS"));
    assert.ok(res.variableMap.has("INSTR_COUNT"));
    assert.ok(res.variableMap.has("ASIG_PHASE"));
    assert.ok(res.variableMap.has("ASIG"));
    assert.ok(res.variableMap.has("AUDIO_OUT"));
  });

  it("lowers 02-melody-score/melody.sco directly from text using default DAEBuilder", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-melody-score", "melody.sco"), "utf8");
    const res = lowerCsoundToDae(src);

    assert.ok(res.dae.getVarCount() > 0);
    assert.ok(res.equationCount >= 2);
    assert.ok(res.stateVarIndices.length >= 1);
    assert.ok(res.variableMap.has("TEMPO"));
    assert.ok(res.variableMap.has("NOTE_COUNT"));
    assert.ok(res.variableMap.has("OSC_PHASE"));
  });
});
