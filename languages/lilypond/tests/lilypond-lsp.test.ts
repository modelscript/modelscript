// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  LilypondErrorCode,
  getLilypondCompletions,
  getLilypondDocumentSymbols,
  getLilypondHover,
  validateLilypond,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = fs.readFileSync(path.resolve(__dirname, "../examples/bwv-minuet.ly"), "utf-8");

describe("@modelscript/lilypond LSP", () => {
  it("validateLilypond returns zero diagnostics on valid sample and detects missing \\version", () => {
    assert.deepEqual(validateLilypond(SAMPLE), []);

    const noVer = "\\score { \\new Staff { c'4 d' e' f' | } }";
    const diags = validateLilypond(noVer);
    assert.ok(diags.some((d) => d.code === LilypondErrorCode.MISSING_VERSION.code));
  });

  it("getLilypondDocumentSymbols extracts \\version, \\header, \\score, \\new Staff, and \\relative", () => {
    const syms = getLilypondDocumentSymbols(SAMPLE);
    const serialized = JSON.stringify(syms);
    assert.ok(serialized.includes("\\version 2.24.0"));
    assert.ok(serialized.includes("\\header"));
    assert.ok(serialized.includes("\\score"));
    assert.ok(serialized.includes("\\new Staff"));
    assert.ok(serialized.includes("\\relative c'"));
  });

  it("getLilypondHover provides command docs, time signature info, and pitch/MIDI hover", () => {
    const cmdHover = getLilypondHover(SAMPLE, { line: 0, character: 2 });
    assert.ok(cmdHover);
    assert.match(cmdHover.contents.value, /\\version/);

    const lines = SAMPLE.split("\n");
    const noteLine = lines.findIndex((l) => l.includes("fis''8."));
    const noteCol = lines[noteLine]!.indexOf("fis''8.") + 1;
    const noteHover = getLilypondHover(SAMPLE, { line: noteLine, character: noteCol });
    assert.ok(noteHover);
    assert.match(noteHover.contents.value, /F#5/);
    assert.match(noteHover.contents.value, /MIDI 78/);
    assert.match(noteHover.contents.value, /3\/16/);
  });

  it("getLilypondCompletions returns LilyPond engraving keywords and note templates", () => {
    const all = getLilypondCompletions(SAMPLE, { line: 0, character: 0 });
    assert.ok(all.some((c) => c.label === "\\version"));
    assert.ok(all.some((c) => c.label === "\\relative"));
    assert.ok(all.some((c) => c.label === "\\time"));

    const filtered = getLilypondCompletions("\\ver", { line: 0, character: 4 });
    assert.ok(filtered.some((c) => c.label === "\\version"));
    assert.ok(!filtered.some((c) => c.label === "\\time"));
  });
});
