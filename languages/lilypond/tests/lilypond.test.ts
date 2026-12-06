// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createWasmParser } from "../src-gen/bindings.js";
import {
  LilypondErrorCode,
  type LilypondSyntaxNode,
  lilypondLanguage,
  lintLilypondDocument,
  lintLilypondSource,
  parseLilypondDuration,
  parseLilypondNoteToken,
  parseLilypondTimeSignature,
  rational,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("GNU LilyPond Parser & Linter (@modelscript/lilypond)", () => {
  it("compiles lilypondLanguage with 0 unresolved GLR conflicts", () => {
    const built = buildParser(lilypondLanguage, {
      sourcePath: path.resolve(__dirname, "../src/language.ts"),
      emitTablesBlob: true,
      tablesOnly: true,
    });
    assert.ok(built.tablesBlob && built.tablesBlob.length > 0);
    assert.equal(built.conflicts?.length ?? 0, 0);
  });

  it("parses LilyPond durations, time signatures, and pitch/rest tokens accurately", () => {
    assert.deepEqual(parseLilypondDuration("4"), rational(1, 4));
    assert.deepEqual(parseLilypondDuration("8."), rational(3, 16));
    assert.deepEqual(parseLilypondDuration("16.."), rational(7, 64));
    assert.equal(parseLilypondDuration("3"), null);
    assert.deepEqual(parseLilypondTimeSignature("3/4"), rational(3, 4));

    const fis = parseLilypondNoteToken("fis''8.");
    assert.equal(fis.valid, true);
    assert.equal(fis.pitchName, "F#5");
    assert.equal(fis.midi, 78);
    assert.deepEqual(fis.duration, rational(3, 16));

    const rest = parseLilypondNoteToken("r4");
    assert.equal(rest.valid, true);
    assert.equal(rest.isRest, true);
    assert.deepEqual(rest.duration, rational(1, 4));
  });

  it("parses and lints a valid LilyPond score cleanly with zero diagnostics", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/bwv-minuet.ly"), "utf-8");
    const tree = parser.parse(sample);
    const rootNode = tree.rootNode as unknown as LilypondSyntaxNode;
    const hasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
    assert.equal(hasErr, false);
    assert.deepEqual(lintLilypondDocument(rootNode, sample), []);
    assert.deepEqual(lintLilypondSource(sample), []);
  });

  it("detects missing \\version (LY2001) and unclosed { ... } / << ... >> blocks (LY1002)", () => {
    const broken = `
\\score {
  \\new Staff <<
    { c'4 d' e' f' |
`;
    const diags = lintLilypondSource(broken);
    assert.ok(diags.some((d) => d.code === LilypondErrorCode.MISSING_VERSION.code));
    const unclosed = diags.filter((d) => d.code === LilypondErrorCode.UNCLOSED_BLOCK.code);
    assert.equal(unclosed.length, 3);
  });

  it("detects invalid pitch/duration tokens (LY3001) and bar check mismatches (LY3002)", () => {
    const badMusic = `\\version "2.24.0"
\\score {
  \\new Staff {
    \\time 3/4
    c'4 d' e' |
    h'4 c'3 r4 |
    c'4 d' |
  }
}`;
    const tree = parser.parse(badMusic);
    const diags = lintLilypondDocument(tree.rootNode as unknown as LilypondSyntaxNode, badMusic);
    const invalidTokens = diags.filter((d) => d.code === LilypondErrorCode.INVALID_PITCH_DURATION.code);
    assert.equal(invalidTokens.length, 2);
    const barErrors = diags.filter((d) => d.code === LilypondErrorCode.BAR_DURATION_MISMATCH.code);
    assert.ok(barErrors.length >= 1);
  });
});
