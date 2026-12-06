// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getAnnisqlCompletions, getAnnisqlDocumentSymbols, getAnnisqlHover, validateAnnisql } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_AQL = fs.readFileSync(path.resolve(__dirname, "../examples/syntax-relations.aql"), "utf-8");

describe("ANNISQL LSP (@modelscript/annisql)", () => {
  it("validateAnnisql returns zero diagnostics on valid query", () => {
    assert.deepEqual(validateAnnisql(SAMPLE_AQL), []);
  });

  it("getAnnisqlDocumentSymbols returns query, node expressions, and relations", () => {
    const symbols = getAnnisqlDocumentSymbols(SAMPLE_AQL);
    assert.equal(symbols.length, 1);
    const q = symbols[0]!;
    assert.equal(q.name, "Query 1");
    assert.ok(q.children?.some((c) => c.name === "#1"));
    assert.ok(q.children?.some((c) => c.name === "#2"));
    assert.ok(q.children?.some((c) => c.name === "#1 > #2"));
  });

  it("getAnnisqlHover resolves node attributes and relation operators", () => {
    const lines = SAMPLE_AQL.split(/\r?\n/);
    const queryLine = lines.findIndex((l) => l.includes('cat="NP"'));
    assert.ok(queryLine >= 0);
    const catChar = (lines[queryLine] ?? "").indexOf('cat="NP"') + 2;
    const hoverAttr = getAnnisqlHover(SAMPLE_AQL, { line: queryLine, character: catChar });
    assert.ok(hoverAttr);
    assert.match(hoverAttr.contents.value, /cat/);
    assert.match(hoverAttr.contents.value, /NP/);

    const relChar = (lines[queryLine] ?? "").indexOf("#1 > #2") + 3;
    const hoverRel = getAnnisqlHover(SAMPLE_AQL, { line: queryLine, character: relChar });
    assert.ok(hoverRel);
    assert.match(hoverRel.contents.value, /dominance/);
  });

  it("getAnnisqlCompletions returns AQL attributes and span operators", () => {
    const completions = getAnnisqlCompletions(SAMPLE_AQL);
    assert.ok(completions.some((c) => c.label === 'tok=""'));
    assert.ok(completions.some((c) => c.label === "_=_"));
    assert.ok(completions.some((c) => c.label === "_i_"));
    assert.ok(completions.some((c) => c.label === '->dep[label=""]'));
  });
});
