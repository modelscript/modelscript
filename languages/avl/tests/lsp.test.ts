// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { avlIndexing } from "../src/indexing.js";
import { getAvlCompletions, getAvlDocumentSymbols, getAvlHover, LspSymbolKind, validateAvl } from "../src/lsp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/avl — LSP Services & Workspace Indexing", () => {
  it("provides diagnostics, document symbols, hover, and completions for AVL decks", () => {
    const wingText = fs.readFileSync(path.join(EXAMPLES_DIR, "01-rectangular-wing", "wing.avl"), "utf8");

    const diags = validateAvl(wingText, "wing.avl");
    assert.equal(diags.length, 0);

    const symbols = getAvlDocumentSymbols(wingText, "wing.avl");
    const surfaceSym = symbols.find((s) => s.name === "Main Wing");
    assert.ok(surfaceSym, "Expected Main Wing surface symbol");
    assert.equal(surfaceSym.kind, LspSymbolKind.Class);
    assert.equal(surfaceSym.children?.length, 2);

    const hoverSurface = getAvlHover(wingText, { line: 5, character: 2 }, "wing.avl");
    assert.ok(hoverSurface);
    assert.ok(hoverSurface.contents.value.includes("SURFACE"));

    const hoverNaca = getAvlHover(wingText, { line: 12, character: 1 }, "wing.avl");
    assert.ok(hoverNaca);
    assert.ok(hoverNaca.contents.value.includes("NACA"));

    const completions = getAvlCompletions(wingText, { line: 0, character: 0 }, "wing.avl");
    assert.ok(completions.some((c) => c.label === "SURFACE"));
    assert.ok(completions.some((c) => c.label === "YDUPLICATE"));
    assert.ok(completions.some((c) => c.label === "Sref"));
  });

  it("matches AVL/XFOIL extensions and content sniffing while rejecting unrelated text", () => {
    assert.equal(avlIndexing.canIndex("wing.avl", ""), true);
    assert.equal(avlIndexing.canIndex("plane.mass", ""), true);
    assert.equal(avlIndexing.canIndex("cruise.run", ""), true);
    assert.equal(avlIndexing.canIndex("naca0012.airfoil", ""), true);

    const sniffMatch = `Test Wing
0.1
0 0 0.0
12.0 1.5 8.0 ! Sref Cref Bref
0.0 0.0 0.0
SURFACE
Wing
8 1.0
SECTION
0 0 0 1.5 0
`;
    assert.equal(avlIndexing.canIndex("untitled.txt", sniffMatch), true);

    // Negative collision checks
    assert.equal(avlIndexing.canIndex("model.mo", "model SURFACE SECTION end SURFACE;"), false);
    assert.equal(avlIndexing.canIndex("notes.txt", "SURFACE mesh SECTION boundary without reference geometry"), false);
    assert.equal(avlIndexing.canIndex("empty.txt", ""), false);
  });
});
