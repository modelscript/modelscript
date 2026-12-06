// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { CsoundErrorCode, lintCsound } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/csound — Semantic & Structural Linter", () => {
  it("reports zero errors on both valid example files", () => {
    const orc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-sine-synth", "sine.orc"), "utf8");
    const sco = fs.readFileSync(path.join(EXAMPLES_DIR, "02-melody-score", "melody.sco"), "utf8");

    const orcDiags = lintCsound(orc, "sine.orc").filter((d) => d.severity === "error");
    const scoDiags = lintCsound(sco, "melody.sco").filter((d) => d.severity === "error");

    assert.equal(orcDiags.length, 0);
    assert.equal(scoDiags.length, 0);
  });

  it("detects unclosed instr blocks, duplicate instruments, and undefined symbols", () => {
    const badOrc = `sr = 44100
kr = 4410
ksmps = 10
instr 1
  asig oscil aundef, 440, 1
  out asig
endin
instr 1
  asig poscil 0.5, 220
`;
    const diags = lintCsound(badOrc, "bad.orc");
    assert.ok(diags.some((d) => d.code === CsoundErrorCode.UNDEFINED_SYMBOL.id));
    assert.ok(diags.some((d) => d.code === CsoundErrorCode.DUPLICATE_INSTRUMENT.id));
    assert.ok(diags.some((d) => d.code === CsoundErrorCode.UNCLOSED_INSTR.id));
  });

  it("detects inconsistent sr/kr/ksmps header rates, invalid opcode arity, and missing output", () => {
    const badHeaderAndArity = `sr = 44100
kr = 4410
ksmps = 32
instr 1
  asig oscil 0.5
endin
`;
    const diags = lintCsound(badHeaderAndArity, "mismatch.orc");
    assert.ok(diags.some((d) => d.code === CsoundErrorCode.INVALID_HEADER_CONSISTENCY.id));
    assert.ok(diags.some((d) => d.code === CsoundErrorCode.INVALID_OPCODE_ARITY.id));
    assert.ok(diags.some((d) => d.code === CsoundErrorCode.MISSING_OUTPUT.id));
  });
});
