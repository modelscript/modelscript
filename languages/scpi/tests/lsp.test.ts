// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { scpiIndexing } from "../src/indexing.js";
import { getScpiCompletions, getScpiDocumentSymbols, getScpiHover, LspSymbolKind, validateScpi } from "../src/lsp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/scpi — LSP & Indexing", () => {
  it("matches .scpi, .gpib, and SCPI content sniffing while rejecting unrelated text", () => {
    const canIndex = scpiIndexing.canIndex!;
    assert.equal(canIndex("bench.scpi", ""), true);
    assert.equal(canIndex("scope.gpib", ""), true);
    assert.equal(canIndex("script.txt", "*IDN?\n:MEASure:VOLTage:DC?"), true);
    assert.equal(canIndex("script.txt", "*RST\n:SOURce:VOLTage 5.0"), true);
    assert.equal(canIndex("script.txt", ":CONFigure:VOLTage:DC 10, 0.001"), true);

    assert.equal(canIndex("model.mo", "model Demo Real x; equation der(x) = -x; end Demo;"), false);
    assert.equal(canIndex("config.json", '{"name": "demo"}'), false);
    assert.equal(canIndex("notes.txt", "plain text with no scpi commands"), false);
  });

  it("provides validateScpi, document symbols, hover, and completions", () => {
    const sweep = fs.readFileSync(path.join(EXAMPLES_DIR, "01-dmm-sweep", "sweep.scpi"), "utf8");

    const diags = validateScpi(sweep, "sweep.scpi");
    assert.deepEqual(diags, []);

    const badDiags = validateScpi("*BOGUS\n", "bad.scpi");
    assert.equal(badDiags.length, 1);
    assert.equal(badDiags[0]?.code, "SCPI2001");
    assert.equal(badDiags[0]?.source, "scpi");

    const symbols = getScpiDocumentSymbols(sweep, "sweep.scpi");
    assert.equal(symbols.length, 1);
    assert.equal(symbols[0]?.kind, LspSymbolKind.Package);
    assert.ok((symbols[0]?.children?.length ?? 0) >= 6);

    // Line 3 (0-indexed): ":SOURce:VOLTage 5.0"
    const hover = getScpiHover(sweep, { line: 3, character: 4 }, "sweep.scpi");
    assert.ok(hover);
    assert.ok(hover.contents.value.includes(":SOURCE:VOLTAGE"));

    const completions = getScpiCompletions(sweep, { line: 0, character: 0 }, "sweep.scpi");
    assert.ok(completions.some((c) => c.label === "*IDN?"));
    assert.ok(completions.some((c) => c.label === ":MEASure:VOLTage:DC?"));
  });
});
