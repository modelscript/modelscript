// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createWasmParser } from "../src-gen/bindings.js";
import {
  AbcErrorCode,
  type AbcSyntaxNode,
  abcLanguage,
  lintAbcDocument,
  lintAbcSource,
  parseAbcLengthMultiplier,
  parseAbcMeter,
  parseAbcUnitLength,
  rational,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("ABC Music Notation Parser & Linter (@modelscript/abc)", () => {
  it("compiles abcLanguage with 0 unresolved GLR conflicts", () => {
    const built = buildParser(abcLanguage, {
      sourcePath: path.resolve(__dirname, "../src/language.ts"),
      emitTablesBlob: true,
      tablesOnly: true,
    });
    assert.ok(built.tablesBlob && built.tablesBlob.length > 0);
    assert.equal(built.conflicts?.length ?? 0, 0);
  });

  it("parses ABC meters, unit note lengths, and exact rational note multipliers", () => {
    assert.deepEqual(parseAbcMeter("C"), rational(4, 4));
    assert.deepEqual(parseAbcMeter("C|"), rational(2, 2));
    assert.deepEqual(parseAbcMeter("6/8"), rational(3, 4));
    assert.equal(parseAbcMeter("none"), "free");
    assert.equal(parseAbcMeter("0/4"), null);
    assert.deepEqual(parseAbcUnitLength("1/8"), rational(1, 8));
    assert.equal(parseAbcUnitLength("1/3"), null);
    assert.deepEqual(parseAbcLengthMultiplier("3/2"), rational(3, 2));
    assert.deepEqual(parseAbcLengthMultiplier("//"), rational(1, 4));
  });

  it("parses and lints a valid ABC tune with pickup anacrusis, grace notes, and chords cleanly", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/cooleys-reel.abc"), "utf-8");
    const tree = parser.parse(sample);
    const rootNode = tree.rootNode as unknown as AbcSyntaxNode;
    const hasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
    assert.equal(hasErr, false);
    assert.deepEqual(lintAbcDocument(rootNode, sample), []);
    assert.deepEqual(lintAbcSource(sample), []);
  });

  it("detects missing required headers X:, T:, K: (ABC2001) and invalid M:/L: (ABC2002/ABC2003)", () => {
    const badHeaders = ["M:0/4", "L:1/3", "C D E F |"].join("\n");
    const diags = lintAbcSource(badHeaders);
    const missing = diags.filter((d) => d.code === AbcErrorCode.MISSING_REQUIRED_HEADER.code);
    assert.equal(missing.length, 3);
    assert.ok(diags.some((d) => d.code === AbcErrorCode.INVALID_METER.code));
    assert.ok(diags.some((d) => d.code === AbcErrorCode.INVALID_UNIT_LENGTH.code));
  });

  it("detects barline duration mismatch (ABC3001) while tolerating anacrusis first bar and tuplets", () => {
    const tuneWithMismatch = [
      "X:1",
      "T:Scale Test",
      "M:4/4",
      "L:1/4",
      "K:C",
      "G | C D E F | (3CDE G A | C D E |]",
    ].join("\n");
    const tree = parser.parse(tuneWithMismatch);
    const diags = lintAbcDocument(tree.rootNode as unknown as AbcSyntaxNode, tuneWithMismatch);
    const barMismatches = diags.filter((d) => d.code === AbcErrorCode.BAR_DURATION_MISMATCH.code);
    assert.equal(barMismatches.length, 1);
    assert.ok(barMismatches[0]!.message.includes("Bar 4"));
  });
});
