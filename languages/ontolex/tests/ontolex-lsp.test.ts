// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getOntolexCompletions,
  getOntolexDefinition,
  getOntolexDocumentSymbols,
  getOntolexHover,
  validateOntolex,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_ONTOLEX = fs.readFileSync(path.resolve(__dirname, "../examples/english-lexicon.ontolex"), "utf-8");

describe("OntoLex LSP (@modelscript/ontolex)", () => {
  it("validateOntolex returns zero diagnostics on valid lexicon", () => {
    assert.deepEqual(validateOntolex(SAMPLE_ONTOLEX), []);
  });

  it("getOntolexDocumentSymbols returns prefixes, lexicons, entries, forms, and senses", () => {
    const symbols = getOntolexDocumentSymbols(SAMPLE_ONTOLEX);
    assert.ok(symbols.some((s) => s.name === "en_lex"));
    const dogEntry = symbols.find((s) => s.name === "dog_n");
    assert.ok(dogEntry);
    assert.ok(dogEntry.children?.some((c) => c.name === "dog_animal"));
    assert.ok(dogEntry.children?.some((c) => c.name === "dogs"));
  });

  it("getOntolexHover and getOntolexDefinition resolve lexicon, entry, and sense references", () => {
    const lines = SAMPLE_ONTOLEX.split(/\r?\n/);
    const lexRefLine = lines.findIndex((l) => l.includes("lexicon: en_lex"));
    assert.ok(lexRefLine >= 0);
    const lexChar = (lines[lexRefLine] ?? "").indexOf("en_lex") + 2;

    const hoverLex = getOntolexHover(SAMPLE_ONTOLEX, { line: lexRefLine, character: lexChar });
    assert.ok(hoverLex);
    assert.match(hoverLex.contents.value, /en_lex/);

    const defLex = getOntolexDefinition(SAMPLE_ONTOLEX, { line: lexRefLine, character: lexChar });
    assert.ok(defLex);
    const declLexLine = lines.findIndex((l) => l.startsWith("lexicon en_lex"));
    assert.equal(defLex.range.start.line, declLexLine);

    const senseRefLine = lines.findIndex((l) => l.includes("relatedSense: dog_animal"));
    assert.ok(senseRefLine >= 0);
    const senseChar = (lines[senseRefLine] ?? "").indexOf("dog_animal") + 2;
    const defSense = getOntolexDefinition(SAMPLE_ONTOLEX, { line: senseRefLine, character: senseChar });
    assert.ok(defSense);
    const declSenseLine = lines.findIndex((l) => l.includes("sense dog_animal"));
    assert.equal(defSense.range.start.line, declSenseLine);
  });

  it("getOntolexCompletions returns OntoLex keywords and declared identifiers", () => {
    const completions = getOntolexCompletions(SAMPLE_ONTOLEX);
    assert.ok(completions.some((c) => c.label === "lexicon"));
    assert.ok(completions.some((c) => c.label === "entry"));
    assert.ok(completions.some((c) => c.label === "dog_n"));
    assert.ok(completions.some((c) => c.label === "dog_animal"));
  });
});
