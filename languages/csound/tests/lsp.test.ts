// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  csoundIndexing,
  getCsoundCompletions,
  getCsoundDocumentSymbols,
  getCsoundHover,
  validateCsound,
} from "../src/index.js";

const SAMPLE_ORC = `; Sine Synth
sr = 44100
kr = 4410
ksmps = 10
nchnls = 1

instr 1
  iamp = p4
  icps = p5
  aenv linen iamp, 0.05, p3, 0.1
  asig oscil aenv, icps, 1
  out asig
endin
`;

describe("@modelscript/csound — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates diagnostics via validateCsound", () => {
    const cleanDiags = validateCsound(SAMPLE_ORC, "sine.orc");
    const errors = cleanDiags.filter((d) => d.severity === 1);
    assert.equal(errors.length, 0);

    const badDiags = validateCsound("sr = 44100\nkr = 4410\nksmps = 20\ninstr 1\n  out amissing\nendin\n");
    assert.ok(badDiags.some((d) => d.code === "CSD3001"));
    assert.ok(badDiags.some((d) => d.code === "CSD2002"));
  });

  it("extracts hierarchical document symbols via getCsoundDocumentSymbols", () => {
    const symbols = getCsoundDocumentSymbols(SAMPLE_ORC, "sine.orc");
    assert.equal(symbols.length, 1);
    const root = symbols[0]!;
    assert.ok(root.children && root.children.length >= 5);
    const names = root.children.map((c) => c.name);
    assert.ok(names.includes("sr"));
    assert.ok(names.includes("instr 1"));
  });

  it("provides hover documentation and completions", () => {
    const hover = getCsoundHover(SAMPLE_ORC, { line: 10, character: 8 }, "sine.orc");
    assert.ok(hover);
    assert.ok(hover.contents.value.includes("oscil"));

    const completions = getCsoundCompletions(SAMPLE_ORC + "\nosc", { line: 14, character: 3 }, "sine.orc");
    assert.ok(completions.some((c) => c.label === "oscil"));
  });

  it("supports UnifiedWorkspace indexing and negative content-sniffing checks via csoundIndexing", () => {
    assert.equal(csoundIndexing.canIndex("synth.orc", ""), true);
    assert.equal(csoundIndexing.canIndex("song.sco", ""), true);
    assert.equal(csoundIndexing.canIndex("patch.csd", ""), true);
    assert.equal(csoundIndexing.canIndex("unknown.txt", SAMPLE_ORC), true);
    assert.equal(csoundIndexing.canIndex("unknown.xml", "<CsoundSynthesizer></CsoundSynthesizer>"), true);
    assert.equal(csoundIndexing.canIndex("notes.txt", "hello world"), false);
    assert.equal(csoundIndexing.canIndex("main.ts", "const instr = 1;"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const mockCtx: {
      uri: string;
      text: string;
      setParsedModel: (m: unknown) => void;
      addSymbol: (name: string) => number;
    } = {
      uri: "sine.orc",
      text: SAMPLE_ORC,
      setParsedModel(m: unknown) {
        parsedModel = m;
      },
      addSymbol(name: string) {
        added.push(name);
        return added.length;
      },
    };

    csoundIndexing.indexFile(mockCtx as unknown as Parameters<typeof csoundIndexing.indexFile>[0]);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("sr"));
    assert.ok(added.includes("instr 1"));
    assert.ok(added.includes("asig"));
  });
});
