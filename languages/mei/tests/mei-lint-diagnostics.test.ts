// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { MeiErrorCode, lintMeiDocument, lintMeiSource, type MeiSyntaxNode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("MEI Negative Lint Diagnostics Coverage (@modelscript/mei)", () => {
  it("reports MEI1001 PARSE_ERROR and MEI1002 MISMATCHED_TAG on malformed XML", () => {
    const unclosed = `<mei><music><body><mdiv><score><section><measure n="1"><note pname="c" oct="4" dur="4"/>`;
    const cstParse = lintMeiDocument(parser.parse(unclosed).rootNode as unknown as MeiSyntaxNode, unclosed);
    const srcParse = lintMeiSource(unclosed);
    assert.ok(
      cstParse.some((d) => d.code === MeiErrorCode.PARSE_ERROR.code),
      "Expected MEI1001 from CST",
    );
    assert.ok(
      srcParse.some((d) => d.code === MeiErrorCode.PARSE_ERROR.code),
      "Expected MEI1001 from source",
    );

    const mismatched = `<mei><music><body><section><measure n="1"><note pname="c" oct="4" dur="4"/></layer></measure></section></body></music></mei>`;
    const cstMismatch = lintMeiDocument(parser.parse(mismatched).rootNode as unknown as MeiSyntaxNode, mismatched);
    const srcMismatch = lintMeiSource(mismatched);
    assert.ok(
      cstMismatch.some((d) => d.code === MeiErrorCode.MISMATCHED_TAG.code || d.code === MeiErrorCode.PARSE_ERROR.code),
      "Expected MEI1002 or MEI1001 from CST",
    );
    assert.ok(
      srcMismatch.some((d) => d.code === MeiErrorCode.MISMATCHED_TAG.code),
      "Expected MEI1002 from source",
    );
  });

  it("reports MEI2001 INVALID_PNAME and MEI2002 INVALID_OCT including inside <chord> and <app>/<rdg>", () => {
    const xml = `<mei><music><body><mdiv><score>
      <scoreDef meter.count="4" meter.unit="4"><staffGrp><staffDef n="1"/></staffGrp></scoreDef>
      <section><measure n="1"><staff n="1"><layer n="1">
        <chord dur="2">
          <note pname="x" oct="4"/>
          <note pname="c" oct="12"/>
        </chord>
        <app>
          <lem><note pname="d" oct="4" dur="2"/></lem>
          <rdg><note pname="z" oct="-1" dur="2"/></rdg>
        </app>
      </layer></staff></measure></section>
    </score></mdiv></body></music></mei>`;

    const diags = lintMeiSource(xml);
    assert.equal(diags.filter((d) => d.code === MeiErrorCode.INVALID_PNAME.code).length, 2);
    assert.equal(diags.filter((d) => d.code === MeiErrorCode.INVALID_OCT.code).length, 2);
  });

  it("reports MEI3001 EMPTY_MEASURE and MEI3002 MEASURE_DURATION_MISMATCH", () => {
    const xml = `<mei><music><body><mdiv><score>
      <scoreDef meter.count="3" meter.unit="4"><staffGrp><staffDef n="1"/></staffGrp></scoreDef>
      <section>
        <measure n="1"/>
        <measure n="2"><staff n="1"><layer n="1"><note pname="c" oct="4" dur="2"/></layer></staff></measure>
      </section>
    </score></mdiv></body></music></mei>`;

    const cstDiags = lintMeiDocument(parser.parse(xml).rootNode as unknown as MeiSyntaxNode, xml);
    const srcDiags = lintMeiSource(xml);
    for (const diags of [cstDiags, srcDiags]) {
      assert.ok(
        diags.some((d) => d.code === MeiErrorCode.EMPTY_MEASURE.code),
        "Expected MEI3001",
      );
      assert.ok(
        diags.some((d) => d.code === MeiErrorCode.MEASURE_DURATION_MISMATCH.code),
        "Expected MEI3002",
      );
    }
  });

  it("reports MEI4001 PARALLEL_FIFTHS and MEI4002 PARALLEL_OCTAVES across staves", () => {
    const xml = `<mei><music><body><mdiv><score>
      <scoreDef meter.count="4" meter.unit="4">
        <staffGrp><staffDef n="1"/><staffDef n="2"/></staffGrp>
      </scoreDef>
      <section><measure n="1">
        <staff n="1"><layer n="1">
          <note pname="g" oct="4" dur="4"/><note pname="a" oct="4" dur="4"/>
          <note pname="c" oct="5" dur="4"/><note pname="d" oct="5" dur="4"/>
        </layer></staff>
        <staff n="2"><layer n="1">
          <note pname="c" oct="4" dur="4"/><note pname="d" oct="4" dur="4"/>
          <note pname="c" oct="4" dur="4"/><note pname="d" oct="4" dur="4"/>
        </layer></staff>
      </measure></section>
    </score></mdiv></body></music></mei>`;

    const diags = lintMeiSource(xml);
    assert.ok(
      diags.some((d) => d.code === MeiErrorCode.PARALLEL_FIFTHS.code),
      "Expected MEI4001",
    );
    assert.ok(
      diags.some((d) => d.code === MeiErrorCode.PARALLEL_OCTAVES.code),
      "Expected MEI4002",
    );
  });
});
