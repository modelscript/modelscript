// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintMeiDocument, lintMeiSource, parseMeiDuration, rational, type MeiSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("MEI Edge Cases, Grace Notes, Rests & Unicode Metadata (@modelscript/mei)", () => {
  it("handles empty and comment-only documents gracefully", () => {
    for (const src of ["", "  \n\t ", "<!-- empty mei -->", "<?xml version='1.0'?><!-- comment -->"]) {
      assert.deepEqual(lintMeiSource(src), []);
    }
  });

  it("ignores grace note duration in measure accounting while still validating pitch attributes", () => {
    const graceMei = `<mei><music><body><mdiv><score>
      <scoreDef meter.count="2" meter.unit="4"><staffGrp><staffDef n="1"/></staffGrp></scoreDef>
      <section><measure n="1"><staff n="1"><layer n="1">
        <note pname="d" oct="5" dur="16" grace="acc"/>
        <note pname="c" oct="5" dur="2"/>
      </layer></staff></measure></section>
    </score></mdiv></body></music></mei>`;

    const tree = parser.parse(graceMei);
    assert.deepEqual(lintMeiDocument(tree.rootNode as unknown as MeiSyntaxNode, graceMei), []);
    assert.deepEqual(lintMeiSource(graceMei), []);
  });

  it("supports <mRest/>, <space/>, single-quoted attributes, and multilingual Unicode titles", () => {
    const xml = `<mei>
  <meiHead><fileDesc><titleStmt>
    <title xml:lang='grc'>Ὕμνος εἰς Μοῦσαν</title>
    <title xml:lang='ar'>الموشح الأندلسي</title>
    <title xml:lang='ja'>雅楽・越天楽</title>
  </titleStmt></fileDesc></meiHead>
  <music><body><mdiv><score>
    <scoreDef meter.count='3' meter.unit='4'><staffGrp><staffDef n='1'/><staffDef n='2'/></staffGrp></scoreDef>
    <section><measure n='1'>
      <staff n='1'><layer n='1'><mRest/></layer></staff>
      <staff n='2'><layer n='1'><note pname='c' oct='3' dur='2'/><space dur='4'/></layer></staff>
    </measure></section>
  </score></mdiv></body></music>
</mei>`;

    const tree = parser.parse(xml);
    assert.deepEqual(lintMeiDocument(tree.rootNode as unknown as MeiSyntaxNode, xml), []);
    assert.deepEqual(lintMeiSource(xml), []);
  });

  it("throws RangeError on zero denominator and returns null for invalid durations", () => {
    assert.throws(() => rational(1, 0), RangeError);
    assert.equal(parseMeiDuration(undefined), null);
    assert.equal(parseMeiDuration("128"), null);
    assert.equal(parseMeiDuration("4", "abc"), null);
    assert.deepEqual(parseMeiDuration("4", "0"), rational(1, 4));
  });
});
