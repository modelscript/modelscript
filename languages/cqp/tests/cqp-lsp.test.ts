// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getCqpCompletions, getCqpDocumentSymbols, getCqpHover, validateCqp } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_CQP = fs.readFileSync(path.resolve(__dirname, "../examples/noun-phrases.cqp"), "utf-8");

describe("CQP LSP (@modelscript/cqp)", () => {
  it("validateCqp returns zero diagnostics on valid query", () => {
    assert.deepEqual(validateCqp(SAMPLE_CQP), []);
  });

  it("getCqpDocumentSymbols returns query, named captures, and within constraint", () => {
    const symbols = getCqpDocumentSymbols(SAMPLE_CQP);
    assert.equal(symbols.length, 1);
    const q = symbols[0]!;
    assert.equal(q.name, "Query 1");
    assert.ok(q.children?.some((c) => c.name === "det"));
    assert.ok(q.children?.some((c) => c.name === "adj"));
    assert.ok(q.children?.some((c) => c.name === "head"));
    assert.ok(q.children?.some((c) => c.name === "within s"));
  });

  it("getCqpHover resolves attribute constraints and within clause", () => {
    const lines = SAMPLE_CQP.split(/\r?\n/);
    const queryLine = lines.findIndex((l) => l.includes('pos="DET"'));
    assert.ok(queryLine >= 0);
    const posChar = (lines[queryLine] ?? "").indexOf('pos="DET"') + 2;
    const hoverAttr = getCqpHover(SAMPLE_CQP, { line: queryLine, character: posChar });
    assert.ok(hoverAttr);
    assert.match(hoverAttr.contents.value, /pos/);
    assert.match(hoverAttr.contents.value, /DET/);

    const withinChar = (lines[queryLine] ?? "").indexOf("within s") + 2;
    const hoverWithin = getCqpHover(SAMPLE_CQP, { line: queryLine, character: withinChar });
    assert.ok(hoverWithin);
    assert.match(hoverWithin.contents.value, /within s/);
  });

  it("getCqpCompletions returns CQP attributes, within clauses, and snippets", () => {
    const completions = getCqpCompletions(SAMPLE_CQP);
    assert.ok(completions.some((c) => c.label === "word"));
    assert.ok(completions.some((c) => c.label === "pos"));
    assert.ok(completions.some((c) => c.label === "within s;"));
  });
});
