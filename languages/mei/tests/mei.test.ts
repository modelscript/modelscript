// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  MeiErrorCode,
  addRational,
  formatRational,
  lintMeiDocument,
  lintMeiSource,
  parseMeiDuration,
  rational,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("MEI XML Parser & Musical Linter (@modelscript/mei)", () => {
  it("computes exact rational durations for all @dur values and @dots", () => {
    assert.deepEqual(parseMeiDuration("long"), rational(4, 1));
    assert.deepEqual(parseMeiDuration("breve"), rational(2, 1));
    assert.deepEqual(parseMeiDuration("4", "1"), rational(3, 8));
    assert.deepEqual(parseMeiDuration("8", "2"), rational(7, 32));
    assert.equal(formatRational(addRational(rational(3, 8), rational(1, 8))), "1/2");
  });

  it("parses valid MEI XML including chord, beam, app/lem/rdg, and dotted notes with zero diagnostics", () => {
    const validMei = `<?xml version="1.0"?>
<mei>
  <meiHead><fileDesc><titleStmt><title>Valid</title></titleStmt></fileDesc></meiHead>
  <music>
    <body>
      <mdiv>
        <score>
          <scoreDef meter.count="4" meter.unit="4">
            <staffGrp>
              <staffDef n="1" lines="5"/>
              <staffDef n="2" lines="5"/>
            </staffGrp>
          </scoreDef>
          <section>
            <measure n="1">
              <staff n="1">
                <layer n="1">
                  <note pname="c" oct="5" dur="4" dots="1"/>
                  <note pname="b" oct="4" dur="8"/>
                  <beam>
                    <note pname="c" oct="5" dur="8"/>
                    <note pname="d" oct="5" dur="8"/>
                  </beam>
                  <rest dur="4"/>
                </layer>
              </staff>
              <staff n="2">
                <layer n="1">
                  <chord dur="2">
                    <note pname="c" oct="3"/>
                    <note pname="g" oct="3"/>
                  </chord>
                  <app>
                    <lem><note pname="f" oct="3" dur="2"/></lem>
                    <rdg><note pname="a" oct="3" dur="2"/></rdg>
                  </app>
                </layer>
              </staff>
            </measure>
          </section>
        </score>
      </mdiv>
    </body>
  </music>
</mei>`;

    const tree = parser.parse(validMei);
    const hasErr =
      typeof (tree.rootNode as any).hasError === "function"
        ? (tree.rootNode as any).hasError()
        : Boolean(tree.rootNode.hasError);
    assert.equal(hasErr, false);
    assert.deepEqual(lintMeiDocument(tree.rootNode as any, validMei), []);
    assert.deepEqual(lintMeiSource(validMei), []);
  });

  it("detects measure duration mismatch, invalid @pname/@oct, and empty <measure>", () => {
    const badMei = `<mei>
  <music><body><mdiv><score>
    <scoreDef meter.count="3" meter.unit="4">
      <staffGrp><staffDef n="1"/></staffGrp>
    </scoreDef>
    <section>
      <measure n="1">
        <staff n="1">
          <layer n="1">
            <note pname="h" oct="10" dur="4"/>
            <note pname="c" oct="4" dur="4"/>
          </layer>
        </staff>
      </measure>
      <measure n="2"/>
    </section>
  </score></mdiv></body></music>
</mei>`;

    const tree = parser.parse(badMei);
    const diags = lintMeiDocument(tree.rootNode as any, badMei);
    assert.ok(diags.some((d) => d.code === MeiErrorCode.INVALID_PNAME.code));
    assert.ok(diags.some((d) => d.code === MeiErrorCode.INVALID_OCT.code));
    assert.ok(diags.some((d) => d.code === MeiErrorCode.MEASURE_DURATION_MISMATCH.code));
    assert.ok(diags.some((d) => d.code === MeiErrorCode.EMPTY_MEASURE.code));
  });

  it("detects parallel fifths and parallel octaves across simultaneous staves", () => {
    const parallelMei = `<mei>
  <music><body><mdiv><score>
    <scoreDef meter.count="4" meter.unit="4">
      <staffGrp>
        <staffDef n="1"/>
        <staffDef n="2"/>
      </staffGrp>
    </scoreDef>
    <section>
      <measure n="1">
        <staff n="1">
          <layer n="1">
            <note pname="g" oct="4" dur="4"/>
            <note pname="a" oct="4" dur="4"/>
            <note pname="c" oct="5" dur="4"/>
            <note pname="d" oct="5" dur="4"/>
          </layer>
        </staff>
        <staff n="2">
          <layer n="1">
            <note pname="c" oct="4" dur="4"/>
            <note pname="d" oct="4" dur="4"/>
            <note pname="c" oct="4" dur="4"/>
            <note pname="d" oct="4" dur="4"/>
          </layer>
        </staff>
      </measure>
    </section>
  </score></mdiv></body></music>
</mei>`;

    const tree = parser.parse(parallelMei);
    const diags = lintMeiDocument(tree.rootNode as any, parallelMei);
    assert.ok(diags.some((d) => d.code === MeiErrorCode.PARALLEL_FIFTHS.code));
    assert.ok(diags.some((d) => d.code === MeiErrorCode.PARALLEL_OCTAVES.code));
  });
});
