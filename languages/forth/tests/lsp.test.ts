// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  forthIndexing,
  getForthCompletions,
  getForthDocumentSymbols,
  getForthHover,
  validateForth,
} from "../src/index.js";

const SAMPLE_FORTH = `\\ Forth Telescope Azimuth Slewing
1000 CONSTANT MAX-RATE
VARIABLE CURR-AZ
: STEP ( -- ) MAX-RATE CURR-AZ +! ;
`;

describe("@modelscript/forth — LSP & Indexing Services", () => {
  it("validates Forth sources and reports LSP diagnostics", () => {
    assert.deepEqual(validateForth(SAMPLE_FORTH, "sample.fth"), []);

    const bad = ": BROKEN ( -- ) UNKNOWN-OP ;\n";
    const diags = validateForth(bad, "bad.fth");
    assert.ok(diags.length > 0);
    assert.equal(diags[0]?.source, "forth");
  });

  it("extracts hierarchical document symbols, hover docs, and completions", () => {
    const symbols = getForthDocumentSymbols(SAMPLE_FORTH, "sample.fth");
    assert.equal(symbols.length, 1);
    const children = symbols[0]?.children ?? [];
    assert.equal(children.length, 3);
    assert.ok(children.some((s) => s.name === "MAX-RATE"));
    assert.ok(children.some((s) => s.name === "CURR-AZ"));
    assert.ok(children.some((s) => s.name === "STEP"));

    const hoverConst = getForthHover(SAMPLE_FORTH, { line: 1, character: 16 }, "sample.fth");
    assert.ok(hoverConst);
    assert.ok(hoverConst.contents.value.includes("MAX-RATE"));

    const hoverBuiltin = getForthHover(SAMPLE_FORTH, { line: 3, character: 32 }, "sample.fth");
    assert.ok(hoverBuiltin);
    assert.ok(hoverBuiltin.contents.value.includes("+!"));

    const completions = getForthCompletions(SAMPLE_FORTH, { line: 0, character: 0 }, "sample.fth");
    assert.ok(completions.some((c) => c.label === "DUP"));
    assert.ok(completions.some((c) => c.label === "STEP"));
  });

  it("sniffs .fs files to index Forth without grabbing F# sources", () => {
    assert.equal(forthIndexing.canIndex?.("app.fth", ""), true);
    assert.equal(forthIndexing.canIndex?.("app.4th", ""), true);
    assert.equal(forthIndexing.canIndex?.("app.forth", ""), true);
    assert.equal(forthIndexing.canIndex?.("slew.fs", SAMPLE_FORTH), true);

    const fsharp = `module App
let add x y = x + y
printfn "%d" (add 1 2)
`;
    assert.equal(forthIndexing.canIndex?.("Program.fs", fsharp), false);
  });
});
