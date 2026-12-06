// SPDX-License-Identifier: AGPL-3.0-or-later

import { createWasmParser } from "@modelscript/dsl/bindings";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  evaluateEdtf,
  evaluateEdtfCst,
  lintEdtfDocument,
  lintEdtfSource,
  type GenericSyntaxNode,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const { parser } = await createWasmParser(path.resolve(__dirname, "../dist/parser.wasm"));

describe("ISO 8601-2 EDTF Language (@modelscript/edtf)", () => {
  it("parses valid historical dates, intervals, seasons, sets, and lists with zero diagnostics", () => {
    const source = fs.readFileSync(path.resolve(__dirname, "../examples/01-historical-dates.edtf"), "utf-8");
    const tree = parser.parse(source);
    const diags = lintEdtfDocument(tree.rootNode as unknown as GenericSyntaxNode, source);
    assert.deepEqual(diags, [], `Expected zero diagnostics, got: ${JSON.stringify(diags)}`);

    const evaluated = evaluateEdtfCst(tree.rootNode as unknown as GenericSyntaxNode, source);
    assert.equal(evaluated.length, 10);
  });

  it("emits E2001 inverted interval, E3001 invalid month, E3002 invalid day, and E3003 malformed qualifier", () => {
    const brokenEdtf = ["2020/2010", "2024-13", "2023-02-29", "2024-21-05", "1984??", "1985/..?"].join("\n");

    const tree = parser.parse(brokenEdtf);
    const cstDiags = lintEdtfDocument(tree.rootNode as unknown as GenericSyntaxNode, brokenEdtf);
    const srcDiags = lintEdtfSource(brokenEdtf);

    for (const diags of [cstDiags, srcDiags]) {
      assert.ok(
        diags.some((d) => d.code === 2001),
        "Expected E2001 inverted-interval",
      );
      assert.ok(
        diags.some((d) => d.code === 3001),
        "Expected E3001 invalid-month",
      );
      assert.ok(
        diags.some((d) => d.code === 3002),
        "Expected E3002 invalid-day",
      );
      assert.ok(
        diags.some((d) => d.code === 3003),
        "Expected E3003 malformed-qualifier",
      );
    }
  });

  it("evaluates EDTF expressions into normalized intervals and uncertainty flags", () => {
    const bce = evaluateEdtf("-0490");
    assert.equal(bce.kind, "date");
    assert.equal(bce.minYear, -490);
    assert.equal(bce.maxYear, -490);
    assert.equal(bce.uncertain, false);
    assert.equal(bce.approximate, false);

    const unspec = evaluateEdtf("198X?");
    assert.equal(unspec.kind, "date");
    assert.equal(unspec.minYear, 1980);
    assert.equal(unspec.maxYear, 1989);
    assert.equal(unspec.uncertain, true);
    assert.equal(unspec.approximate, false);
    assert.equal(unspec.unspecified, true);

    const interval = evaluateEdtf("0450~/0500%");
    assert.equal(interval.kind, "interval");
    assert.equal(interval.minYear, 450);
    assert.equal(interval.maxYear, 500);
    assert.equal(interval.uncertain, true);
    assert.equal(interval.approximate, true);

    const openEnd = evaluateEdtf("1985-04-12/..");
    assert.equal(openEnd.kind, "interval");
    assert.equal(openEnd.minYear, 1985);
    assert.equal(openEnd.maxYear, null);

    const season = evaluateEdtf("2001-21");
    assert.equal(season.season, "spring");
    assert.equal(season.minDate, "2001-03-01");
    assert.equal(season.maxDate, "2001-05-31");

    const setVal = evaluateEdtf("[1667,1670..1672]");
    assert.equal(setVal.kind, "set");
    assert.equal(setVal.minYear, 1667);
    assert.equal(setVal.maxYear, 1672);
  });
});
