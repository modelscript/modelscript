// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ascendIndexing } from "../src/indexing.js";
import {
  getAscendCompletions,
  getAscendDocumentSymbols,
  getAscendHover,
  LspSymbolKind,
  validateAscend,
} from "../src/lsp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/ascend — LSP & Workspace Indexing", () => {
  it("supports extension matching and content sniffing without false positives", () => {
    assert.equal(ascendIndexing.canIndex("flash.a4c", ""), true);
    assert.equal(ascendIndexing.canIndex("atoms.a4l", ""), true);
    assert.equal(ascendIndexing.canIndex("unit.asc", ""), true);

    const sniffValid = "MODEL m;\n  x IS_A real;\n  x = 1;\nEND m;";
    assert.equal(ascendIndexing.canIndex("unknown.txt", sniffValid), true);

    const modelicaText = "model Pendulum\n  Real x;\nequation\n  x = 1;\nend Pendulum;";
    assert.equal(ascendIndexing.canIndex("Pendulum.mo", modelicaText), false);
    assert.equal(ascendIndexing.canIndex("unknown.txt", modelicaText), false);
  });

  it("provides validateAscend, document symbols, hover, and completions", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-flash-drum", "flash.a4c"), "utf8");

    assert.deepEqual(validateAscend(src, "flash.a4c"), []);

    const symbols = getAscendDocumentSymbols(src, "flash.a4c");
    assert.equal(symbols.length, 1);
    assert.equal(symbols[0]?.name, "flash_drum");
    assert.equal(symbols[0]?.kind, LspSymbolKind.Class);
    assert.ok((symbols[0]?.children?.length ?? 0) >= 8);

    const hoverKw = getAscendHover(src, { line: 1, character: 2 }, "flash.a4c");
    assert.ok(hoverKw && hoverKw.contents.value.includes("MODEL"));

    const hoverVar = getAscendHover(src, { line: 2, character: 2 }, "flash.a4c");
    assert.ok(hoverVar && hoverVar.contents.value.includes("molar_rate"));

    const completions = getAscendCompletions(src, { line: 4, character: 2 }, "flash.a4c");
    assert.ok(completions.some((c) => c.label === "FIX"));
    assert.ok(completions.some((c) => c.label === "flash_drum"));
    assert.ok(completions.some((c) => c.label === "molar_rate"));
  });
});
