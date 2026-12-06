// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getEdtfCompletions, getEdtfDocumentSymbols, getEdtfHover } from "../src/index.js";

const SAMPLE_EDTF = `# Historical dates
-0490
198X?
0450~/0500%
2001-21
[1667,1670..1672]`;

describe("EDTF LSP Services (@modelscript/edtf)", () => {
  it("extracts document symbols for dates, intervals, seasons, and sets", () => {
    const syms = getEdtfDocumentSymbols(SAMPLE_EDTF);
    assert.equal(syms.length, 5);
    assert.equal(syms[0]!.name, "-0490");
    assert.equal(syms[1]!.name, "198X?");
    assert.ok(syms[1]!.detail?.includes("uncertain"));
    assert.equal(syms[2]!.name, "0450~/0500%");
    assert.equal(syms[2]!.children?.length, 2);
    assert.equal(syms[3]!.name, "2001-21");
    assert.ok(syms[3]!.detail?.includes("spring"));
    assert.equal(syms[4]!.name, "[1667,1670..1672]");
    assert.equal(syms[4]!.children?.length, 2);
    assert.deepEqual(getEdtfDocumentSymbols(""), []);
  });

  it("evaluates EDTF expressions in hover with normalized date bounds and qualifiers", () => {
    const h1 = getEdtfHover(SAMPLE_EDTF, { line: 2, character: 2 });
    assert.ok(h1);
    assert.equal(h1.contents.kind, "markdown");
    assert.ok(h1.contents.value.includes("1980-01-01 .. 1989-12-31"));
    assert.ok(h1.contents.value.includes("uncertain"));
    assert.ok(h1.contents.value.includes("unspecified"));

    const hSeason = getEdtfHover(SAMPLE_EDTF, { line: 4, character: 3 });
    assert.ok(hSeason);
    assert.ok(hSeason.contents.value.includes("spring"));
    assert.ok(hSeason.contents.value.includes("2001-03-01 .. 2001-05-31"));

    assert.equal(getEdtfHover(SAMPLE_EDTF, { line: 0, character: 2 }), null);
  });

  it("provides ISO 8601-2 EDTF qualifiers, seasons, and interval completions", () => {
    const items = getEdtfCompletions(SAMPLE_EDTF, { line: 1, character: 0 });
    assert.ok(items.some((i) => i.label === "?"));
    assert.ok(items.some((i) => i.label === "~"));
    assert.ok(items.some((i) => i.label === "%"));
    assert.ok(items.some((i) => i.label.includes("Spring")));
    assert.ok(items.some((i) => i.label === "YYYY/YYYY"));
  });
});
