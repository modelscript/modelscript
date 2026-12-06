// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getModsCompletions, getModsDocumentSymbols, getModsHover, validateMods } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");
const BOOK_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-single-book.mods"), "utf-8");

describe("@modelscript/mods — LSP Services", () => {
  it("validates MODS documents via validateMods", () => {
    const clean = validateMods(BOOK_SOURCE, "01-single-book.mods");
    assert.equal(clean.length, 0);

    const bad = validateMods(
      `<mods><name><role><roleTerm type="code">nope</roleTerm></role></name></mods>`,
      "bad.mods",
    );
    assert.ok(bad.some((d) => d.code === "MODS3001"));
    assert.ok(bad.some((d) => d.code === "MODS4001"));
  });

  it("extracts hierarchical document symbols via getModsDocumentSymbols", () => {
    const symbols = getModsDocumentSymbols(BOOK_SOURCE, "01-single-book.mods");
    assert.equal(symbols.length, 1);
    const root = symbols[0];
    assert.ok(root);
    assert.equal(root.name, "<mods>");
    assert.equal(root.detail, "Passages from the Life of a Philosopher");

    const childNames = (root.children ?? []).map((c) => c.name);
    assert.ok(childNames.includes("<titleInfo>"));
    assert.ok(childNames.includes("<name>"));
    assert.ok(childNames.includes("<originInfo>"));
  });

  it("provides markdown hover documentation via getModsHover", () => {
    const lines = BOOK_SOURCE.split(/\r?\n/);
    const roleLine = lines.findIndex((l) => l.includes("<roleTerm"));
    assert.ok(roleLine >= 0);

    const tagCol = lines[roleLine]!.indexOf("roleTerm") + 2;
    const elHover = getModsHover(BOOK_SOURCE, { line: roleLine, character: tagCol });
    assert.ok(elHover);
    assert.ok(elHover.contents.value.includes("<roleTerm>"));

    const autCol = lines[roleLine]!.indexOf(">aut<") + 2;
    const relHover = getModsHover(BOOK_SOURCE, { line: roleLine, character: autCol });
    assert.ok(relHover);
    assert.ok(relHover.contents.value.includes("Author"));
  });

  it("provides MODS element and MARC relator completions via getModsCompletions", () => {
    const tagItems = getModsCompletions("<mods><title", { line: 0, character: 12 });
    assert.ok(tagItems.some((i) => i.label === "titleInfo"));
    assert.ok(tagItems.some((i) => i.label === "title"));

    const roleItems = getModsCompletions('<roleTerm type="code">tr', { line: 0, character: 24 });
    assert.ok(roleItems.some((i) => i.label === "trl"));
    assert.ok(!roleItems.some((i) => i.label === "aut"));
  });
});
