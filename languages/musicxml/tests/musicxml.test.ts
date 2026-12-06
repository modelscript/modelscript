// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildParser } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createWasmParser } from "../src-gen/bindings.js";
import {
  MusicXmlErrorCode,
  type MusicXmlSyntaxNode,
  expectedMusicXmlMeasureDuration,
  lintMusicXmlDocument,
  lintMusicXmlSource,
  musicxmlLanguage,
  rational,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("MusicXML Parser & Linter (@modelscript/musicxml)", () => {
  it("compiles musicxmlLanguage with 0 unresolved GLR conflicts", () => {
    const built = buildParser(musicxmlLanguage, {
      sourcePath: path.resolve(__dirname, "../src/language.ts"),
      emitTablesBlob: true,
      tablesOnly: true,
    });
    assert.ok(built.tablesBlob && built.tablesBlob.length > 0);
    assert.equal(built.conflicts?.length ?? 0, 0);
  });

  it("computes exact rational measure expectations for <divisions> * <beats> * 4 / <beat-type>", () => {
    assert.deepEqual(expectedMusicXmlMeasureDuration(2, 4, 4), rational(8, 1));
    assert.deepEqual(expectedMusicXmlMeasureDuration(4, 6, 8), rational(12, 1));
    assert.deepEqual(expectedMusicXmlMeasureDuration(1, 3, 8), rational(3, 2));
  });

  it("parses and lints a valid MusicXML score cleanly with zero diagnostics", () => {
    const sample = fs.readFileSync(path.resolve(__dirname, "../examples/simple-chorale.musicxml"), "utf-8");
    const tree = parser.parse(sample);
    const rootNode = tree.rootNode as unknown as MusicXmlSyntaxNode;
    const hasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
    assert.equal(hasErr, false);
    assert.deepEqual(lintMusicXmlDocument(rootNode, sample), []);
    assert.deepEqual(lintMusicXmlSource(sample), []);
  });

  it("detects undeclared <part id>, invalid <step>/<octave>, and measure duration mismatch", () => {
    const badXml = `<score-partwise version="4.0">
  <part-list>
    <score-part id="P1"><part-name>Piano</part-name></score-part>
  </part-list>
  <part id="P2">
    <measure number="1">
      <attributes>
        <divisions>2</divisions>
        <time><beats>3</beats><beat-type>4</beat-type></time>
      </attributes>
      <note>
        <pitch><step>H</step><octave>10</octave></pitch>
        <duration>2</duration>
      </note>
      <note>
        <pitch><step>C</step><octave>4</octave></pitch>
        <duration>2</duration>
      </note>
    </measure>
  </part>
</score-partwise>`;

    const tree = parser.parse(badXml);
    const diags = lintMusicXmlDocument(tree.rootNode as unknown as MusicXmlSyntaxNode, badXml);
    assert.ok(diags.some((d) => d.code === MusicXmlErrorCode.UNDECLARED_PART.code));
    assert.ok(diags.some((d) => d.code === MusicXmlErrorCode.INVALID_STEP.code));
    assert.ok(diags.some((d) => d.code === MusicXmlErrorCode.INVALID_OCTAVE.code));
    assert.ok(diags.some((d) => d.code === MusicXmlErrorCode.MEASURE_DURATION_MISMATCH.code));
  });

  it("detects mismatched XML closing tags (MXML1002)", () => {
    const mismatched = `<score-partwise>
  <part-list><score-part id="P1"><part-name>Flute</part-name></score-part></part-list>
  <part id="P1">
    <measure number="1">
      <note><pitch><step>C</step><octave>4</octave></pitch><duration>4</rest></note>
    </measure>
  </part>
</score-partwise>`;

    const diags = lintMusicXmlSource(mismatched);
    assert.ok(diags.some((d) => d.code === MusicXmlErrorCode.MISMATCHED_TAG.code));
  });
});
