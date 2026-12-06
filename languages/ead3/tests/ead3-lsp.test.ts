// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getEad3Completions, getEad3DocumentSymbols, getEad3Hover, validateEad3 } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");
const FONDS_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-fonds-finding-aid.ead"), "utf-8");

describe("@modelscript/ead3 — LSP Services", () => {
  it("validates EAD3 documents via validateEad3", () => {
    const clean = validateEad3(FONDS_SOURCE, "01-fonds-finding-aid.ead");
    assert.equal(clean.length, 0);

    const bad = validateEad3(`<ead><archdesc level="unknown"><did></did></archdesc></ead>`, "bad.ead");
    assert.ok(bad.some((d) => d.code === "EAD3001"));
    assert.ok(bad.some((d) => d.code === "EAD3004"));
    assert.ok(bad.some((d) => d.code === "EAD4001"));
  });

  it("extracts hierarchical archival document symbols via getEad3DocumentSymbols", () => {
    const symbols = getEad3DocumentSymbols(FONDS_SOURCE, "01-fonds-finding-aid.ead");
    assert.equal(symbols.length, 1);
    const eadRoot = symbols[0];
    assert.ok(eadRoot);
    assert.equal(eadRoot.name, "<ead>");

    const childNames = (eadRoot.children ?? []).map((c) => c.name);
    assert.ok(childNames.includes("<control>"));
    assert.ok(childNames.includes("<archdesc>"));

    const archdesc = eadRoot.children?.find((c) => c.name === "<archdesc>");
    assert.ok(archdesc?.detail?.includes("fonds"));
    assert.ok(archdesc?.detail?.includes("Ada Lovelace Papers"));
  });

  it("provides markdown hover documentation via getEad3Hover", () => {
    const lines = FONDS_SOURCE.split(/\r?\n/);
    const archLine = lines.findIndex((l) => l.includes("<archdesc"));
    assert.ok(archLine >= 0);

    const tagCol = lines[archLine]!.indexOf("archdesc") + 2;
    const elHover = getEad3Hover(FONDS_SOURCE, { line: archLine, character: tagCol });
    assert.ok(elHover);
    assert.ok(elHover.contents.value.includes("<archdesc>"));

    const fondsCol = lines[archLine]!.indexOf("fonds") + 1;
    const levelHover = getEad3Hover(FONDS_SOURCE, { line: archLine, character: fondsCol });
    assert.ok(levelHover);
    assert.ok(levelHover.contents.value.includes("fonds"));
  });

  it("provides EAD3 element and @level value completions via getEad3Completions", () => {
    const tagItems = getEad3Completions("<ead><unit", { line: 0, character: 10 });
    assert.ok(tagItems.some((i) => i.label === "unittitle"));
    assert.ok(tagItems.some((i) => i.label === "unitdate"));

    const levelItems = getEad3Completions('<archdesc level="sub', { line: 0, character: 20 });
    assert.ok(levelItems.some((i) => i.label === "subfonds"));
    assert.ok(levelItems.some((i) => i.label === "subseries"));
    assert.ok(!levelItems.some((i) => i.label === "fonds"));
  });
});
