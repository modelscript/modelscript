// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getCldfCompletions, getCldfDocumentSymbols, getCldfHover, validateCldf } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_CLDF = fs.readFileSync(path.resolve(__dirname, "../examples/wordlist.cldf.json"), "utf-8");

describe("CLDF LSP (@modelscript/cldf)", () => {
  it("validateCldf returns zero diagnostics on valid wordlist.cldf.json", () => {
    assert.deepEqual(validateCldf(SAMPLE_CLDF), []);
  });

  it("getCldfDocumentSymbols returns table, column, and foreign key hierarchy", () => {
    const symbols = getCldfDocumentSymbols(SAMPLE_CLDF);
    assert.equal(symbols.length, 3);
    assert.equal(symbols[0]?.name, "forms.csv");
    assert.ok(symbols[0]?.children?.some((c) => c.name === "Language_ID"));
    assert.ok(symbols[0]?.children?.some((c) => c.name === "FK(Language_ID)"));
  });

  it("getCldfHover provides markdown hover info for columns and foreignKeys", () => {
    const lines = SAMPLE_CLDF.split(/\r?\n/);
    const colLine = lines.findIndex((l) => l.includes('"Language_ID"'));
    assert.ok(colLine >= 0);
    const hoverCol = getCldfHover(SAMPLE_CLDF, { line: colLine, character: 18 });
    assert.ok(hoverCol);
    assert.match(hoverCol.contents.value, /Language_ID/);

    const fkLine = lines.findIndex((l) => l.includes('"languages.csv"'));
    assert.ok(fkLine >= 0);
    const hoverFk = getCldfHover(SAMPLE_CLDF, { line: fkLine, character: 20 });
    assert.ok(hoverFk);
    assert.match(hoverFk.contents.value, /CLDF Foreign Key|CLDF Table/);
  });

  it("getCldfCompletions includes CSVW context, CLDF module URIs, and table URLs", () => {
    const completions = getCldfCompletions(SAMPLE_CLDF);
    assert.ok(completions.some((c) => c.label === "http://www.w3.org/ns/csvw"));
    assert.ok(completions.some((c) => c.label.includes("Wordlist")));
    assert.ok(completions.some((c) => c.label === "forms.csv"));
  });
});
