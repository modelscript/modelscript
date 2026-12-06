// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { compileMeiDocument, lintMeiDocument, type MeiSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

const MEI_CORPUS: ReadonlyArray<{ id: string; xml: string }> = [
  {
    id: "four-four-chorale",
    xml: `<?xml version="1.0" encoding="UTF-8"?>
<mei xmlns="http://www.music-encoding.org/ns/mei">
  <meiHead><fileDesc><titleStmt><title>Chorale</title></titleStmt></fileDesc></meiHead>
  <music><body><mdiv><score>
    <scoreDef meter.count="4" meter.unit="4"><staffGrp><staffDef n="1"/><staffDef n="2"/></staffGrp></scoreDef>
    <section><measure n="1">
      <staff n="1"><layer n="1"><note pname="c" oct="5" dur="2"/><note pname="b" oct="4" dur="4"/><note pname="a" oct="4" dur="4"/></layer></staff>
      <staff n="2"><layer n="1"><note pname="c" oct="4" dur="2"/><note pname="d" oct="4" dur="4"/><note pname="f" oct="4" dur="4"/></layer></staff>
    </measure></section>
  </score></mdiv></body></music>
</mei>`,
  },
  {
    id: "six-eight-compound",
    xml: `<?xml version="1.0" encoding="UTF-8"?>
<mei xmlns="http://www.music-encoding.org/ns/mei">
  <meiHead><fileDesc><titleStmt><title>Siciliana 6/8</title></titleStmt></fileDesc></meiHead>
  <music><body><mdiv><score>
    <scoreDef meter.count="6" meter.unit="8"><staffGrp><staffDef n="1"/></staffGrp></scoreDef>
    <section><measure n="1">
      <staff n="1"><layer n="1">
        <beam><note pname="g" oct="4" dur="8" dots="1"/><note pname="a" oct="4" dur="16"/><note pname="b" oct="4" dur="8"/></beam>
        <note pname="c" oct="5" dur="4" dots="1"/>
      </layer></staff>
    </measure></section>
  </score></mdiv></body></music>
</mei>`,
  },
  {
    id: "three-four-triplet",
    xml: `<?xml version="1.0" encoding="UTF-8"?>
<mei xmlns="http://www.music-encoding.org/ns/mei">
  <meiHead><fileDesc><titleStmt><title>Waltz Triplet</title></titleStmt></fileDesc></meiHead>
  <music><body><mdiv><score>
    <scoreDef meter.count="3" meter.unit="4"><staffGrp><staffDef n="1"/></staffGrp></scoreDef>
    <section><measure n="1">
      <staff n="1"><layer n="1">
        <tuplet num="3" numbase="2">
          <note pname="c" oct="5" dur="8"/>
          <note pname="d" oct="5" dur="8"/>
          <note pname="e" oct="5" dur="8"/>
        </tuplet>
        <note pname="g" oct="4" dur="2"/>
      </layer></staff>
    </measure></section>
  </score></mdiv></body></music>
</mei>`,
  },
  {
    id: "critical-apparatus-mrest",
    xml: `<?xml version="1.0" encoding="UTF-8"?>
<mei xmlns="http://www.music-encoding.org/ns/mei">
  <meiHead><fileDesc><titleStmt><title>Apparatus Score</title></titleStmt></fileDesc></meiHead>
  <music><body><mdiv><score>
    <scoreDef meter.count="2" meter.unit="2"><staffGrp><staffDef n="1"/><staffDef n="2"/></staffGrp></scoreDef>
    <section>
      <measure n="1">
        <staff n="1"><layer n="1">
          <app><lem><note pname="d" oct="5" dur="1"/></lem><rdg><note pname="f" oct="5" dur="1"/></rdg></app>
        </layer></staff>
        <staff n="2"><layer n="1"><mRest/></layer></staff>
      </measure>
    </section>
  </score></mdiv></body></music>
</mei>`,
  },
];

describe("MEI WASM GLR Parser Corpus Stress Tests (@modelscript/mei)", () => {
  it("parses all 4 polyphonic/meter/apparatus MEI corpus scores cleanly", () => {
    for (const entry of MEI_CORPUS) {
      const tree = parser.parse(entry.xml);
      const root = tree.rootNode as unknown as MeiSyntaxNode;
      const hasErr = typeof root.hasError === "function" ? root.hasError() : Boolean(root.hasError);
      assert.equal(hasErr, false, `Unexpected parse error in ${entry.id}`);

      const diags = lintMeiDocument(root, entry.xml);
      assert.deepEqual(diags, [], `Unexpected diagnostics in ${entry.id}: ${JSON.stringify(diags)}`);

      const compiled = compileMeiDocument(entry.xml);
      assert.deepEqual(compiled.diagnostics, []);
      assert.ok(compiled.measureCount >= 1);
    }
  });

  it("parses bundled example.mei and a 32-measure two-voice score cleanly", () => {
    const example = fs.readFileSync(path.resolve(__dirname, "../examples/01-chorale-excerpt/example.mei"), "utf-8");
    const exTree = parser.parse(example);
    assert.deepEqual(lintMeiDocument(exTree.rootNode as unknown as MeiSyntaxNode, example), []);

    const measures = Array.from({ length: 32 }, (_, idx) => {
      const n = idx + 1;
      const upper = idx % 2 === 0 ? "e" : "c";
      const lower = idx % 2 === 0 ? "c" : "e";
      return `<measure n="${n}">
        <staff n="1"><layer n="1"><note pname="${upper}" oct="5" dur="2"/><note pname="d" oct="5" dur="2"/></layer></staff>
        <staff n="2"><layer n="1"><note pname="${lower}" oct="3" dur="2"/><note pname="g" oct="3" dur="2"/></layer></staff>
      </measure>`;
    }).join("\n");

    const score = `<mei><meiHead><fileDesc><titleStmt><title>32-Bar</title></titleStmt></fileDesc></meiHead>
<music><body><mdiv><score>
  <scoreDef meter.count="4" meter.unit="4"><staffGrp><staffDef n="1"/><staffDef n="2"/></staffGrp></scoreDef>
  <section>${measures}</section>
</score></mdiv></body></music></mei>`;

    const tree = parser.parse(score);
    assert.deepEqual(lintMeiDocument(tree.rootNode as unknown as MeiSyntaxNode, score), []);
    const compiled = compileMeiDocument(score);
    assert.equal(compiled.measureCount, 32);
    assert.equal(compiled.noteCount, 128);
    assert.deepEqual(compiled.totalNoteDuration, { num: 64, den: 1 });
  });
});
