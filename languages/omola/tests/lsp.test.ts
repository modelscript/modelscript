// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  getOmolaCompletions,
  getOmolaDocumentSymbols,
  getOmolaHover,
  omolaIndexing,
  validateOmola,
} from "../src/index.js";

const SAMPLE_MODEL = `% Sample OMOLA Oscillator
HarmonicOscillator ISA Model;
  PARAMETER omega0 = 2.0;
  VARIABLE x, v;
  EQUATION
    x' = v;
    v' = -omega0 * omega0 * x;
END HarmonicOscillator;
`;

function createMockIndexContext(
  uri: string,
  text: string,
): { ctx: DslIndexFileContext; added: string[]; getParsedModelValue: () => unknown } {
  const added: string[] = [];
  let parsed: unknown = null;

  const ctx: DslIndexFileContext = {
    uri,
    text,
    extension: uri.endsWith(".omola") ? ".omola" : ".om",
    language: "omola",
    emitSymbol(symbol) {
      added.push(symbol.name);
      return added.length;
    },
    addSymbol(name) {
      added.push(name);
      return added.length;
    },
    getFileIndex() {
      return {};
    },
    setParsedModel<T = unknown>(model: T) {
      parsed = model;
    },
    getParsedModel<T = unknown>() {
      return parsed as T | undefined;
    },
    getDocumentText() {
      return undefined;
    },
    listDocumentUris() {
      return [uri];
    },
    findCompanionUri() {
      return undefined;
    },
  };

  return {
    ctx,
    added,
    getParsedModelValue: () => parsed,
  };
}

describe("@modelscript/omola — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates OMOLA models via validateOmola", () => {
    const clean = validateOmola(SAMPLE_MODEL);
    assert.equal(clean.length, 0);

    const invalid = validateOmola("Broken ISA Model;\n  VARIABLE x;\n  EQUATION\n    x' = unknownVar;\nEND Wrong;\n");
    assert.ok(invalid.some((d) => d.code === "OML1002"));
    assert.ok(invalid.some((d) => d.code === "OML2002"));
  });

  it("extracts hierarchical document symbols via getOmolaDocumentSymbols", () => {
    const symbols = getOmolaDocumentSymbols(SAMPLE_MODEL);
    assert.equal(symbols.length, 1);

    const root = symbols[0]!;
    assert.equal(root.name, "HarmonicOscillator");
    assert.ok(root.children && root.children.length === 3);

    const names = root.children.map((c) => c.name);
    assert.ok(names.includes("omega0"));
    assert.ok(names.includes("x"));
    assert.ok(names.includes("v"));
  });

  it("provides markdown hover and completions", () => {
    const kwHover = getOmolaHover(SAMPLE_MODEL, { line: 4, character: 3 });
    assert.ok(kwHover);
    assert.ok(kwHover.contents.value.includes("EQUATION"));

    const paramHover = getOmolaHover(SAMPLE_MODEL, { line: 2, character: 14 });
    assert.ok(paramHover);
    assert.ok(paramHover.contents.value.includes("omega0"));

    const allCompletions = getOmolaCompletions(SAMPLE_MODEL, { line: 5, character: 0 });
    assert.ok(allCompletions.some((c) => c.label === "EQUATION"));
    assert.ok(allCompletions.some((c) => c.label === "omega0"));

    const prefixCompletions = getOmolaCompletions(`${SAMPLE_MODEL}\nPAR`, { line: 9, character: 3 });
    assert.ok(prefixCompletions.some((c) => c.label === "PARAMETER"));
  });

  it("supports extension and content sniffing in omolaIndexing", () => {
    assert.equal(omolaIndexing.canIndex?.("tank.om", ""), true);
    assert.equal(omolaIndexing.canIndex?.("motor.omola", ""), true);
    assert.equal(omolaIndexing.canIndex?.("snippet.txt", SAMPLE_MODEL), true);
    assert.equal(omolaIndexing.canIndex?.("notes.txt", "Lisa is a variable in prose"), false);
    assert.equal(omolaIndexing.canIndex?.("other.txt", "Foo ISA Bar; END Foo;"), false);

    const { ctx, added, getParsedModelValue } = createMockIndexContext("oscillator.om", SAMPLE_MODEL);
    omolaIndexing.indexFile?.(ctx);

    assert.ok(getParsedModelValue() !== null);
    assert.ok(added.includes("HarmonicOscillator"));
    assert.ok(added.includes("omega0"));
    assert.ok(added.includes("x"));
    assert.ok(added.includes("v"));
  });
});
