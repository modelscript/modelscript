// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { zemaxIndexing } from "../src/indexing.js";
import {
  getZemaxCompletions,
  getZemaxDocumentSymbols,
  getZemaxHover,
  LspSymbolKind,
  validateZemax,
} from "../src/lsp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/zemax — LSP Services & Workspace Indexing", () => {
  it("provides diagnostics, document symbols, hover, and completions for Zemax & CODE V", () => {
    const singletText = fs.readFileSync(path.join(EXAMPLES_DIR, "01-biconvex-singlet", "singlet.zmx"), "utf8");
    const doubletText = fs.readFileSync(path.join(EXAMPLES_DIR, "02-codev-doublet", "doublet.seq"), "utf8");

    assert.deepEqual(validateZemax(singletText, "singlet.zmx"), []);
    assert.deepEqual(validateZemax(doubletText, "doublet.seq"), []);

    const symbols = getZemaxDocumentSymbols(singletText, "singlet.zmx");
    assert.ok(symbols.some((s) => s.name === "ENPD" && s.kind === LspSymbolKind.Constant));
    const surf1 = symbols.find((s) => s.name === "SURF 1");
    assert.ok(surf1, "Expected SURF 1 document symbol");
    assert.equal(surf1.kind, LspSymbolKind.Class);
    assert.ok((surf1.children?.length ?? 0) >= 3);

    const hoverEnpd = getZemaxHover(singletText, { line: 4, character: 1 }, "singlet.zmx");
    assert.ok(hoverEnpd);
    assert.ok(hoverEnpd.contents.value.includes("ENPD"));

    const hoverGlass = getZemaxHover(singletText, { line: 14, character: 9 }, "singlet.zmx");
    assert.ok(hoverGlass);
    assert.ok(hoverGlass.contents.value.includes("N-BK7"));

    const hoverRdy = getZemaxHover(doubletText, { line: 5, character: 3 }, "doublet.seq");
    assert.ok(hoverRdy);
    assert.ok(hoverRdy.contents.value.includes("RDY"));

    const completions = getZemaxCompletions(singletText, { line: 0, character: 0 }, "singlet.zmx");
    assert.ok(completions.some((c) => c.label === "SURF"));
    assert.ok(completions.some((c) => c.label === "CURV"));
    assert.ok(completions.some((c) => c.label === "RDY"));
    assert.ok(completions.some((c) => c.label === "N-BK7"));
  });

  it("matches Zemax/CODE V extensions and disambiguates .seq files from PSS/E", () => {
    assert.equal(zemaxIndexing.canIndex("singlet.zmx", ""), true);
    assert.equal(zemaxIndexing.canIndex("triplet.len", ""), true);

    const doubletText = fs.readFileSync(path.join(EXAMPLES_DIR, "02-codev-doublet", "doublet.seq"), "utf8");
    assert.equal(zemaxIndexing.canIndex("doublet.seq", doubletText), true);
    assert.equal(zemaxIndexing.canIndex("untitled.txt", "VERS 190513\nSURF 1\nCURV 0.01\nDISZ 5.0\nGLAS N-BK7"), true);

    // Negative collision checks against PSS/E .seq files and unrelated files
    const psseSeq = `0 / PSS/E Sequence Data
101, 0.0, 0.05, 0.0, 0.04, 0.0, 0.02
0 / END OF POSITIVE SEQUENCE SHUNT DATA
0 / END OF SEQUENCE DATA
`;
    assert.equal(zemaxIndexing.canIndex("ieee9.seq", psseSeq), false);
    assert.equal(zemaxIndexing.canIndex("empty.seq", ""), false);
    assert.equal(zemaxIndexing.canIndex("notes.txt", "plain engineering notes without optical keywords"), false);
  });
});
