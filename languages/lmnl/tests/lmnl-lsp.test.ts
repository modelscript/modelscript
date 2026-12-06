// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getLmnlCompletions, getLmnlDocumentSymbols, getLmnlHover, validateLmnl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");
const SONNET_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-overlapping-sonnet.lmnl"), "utf-8");

describe("@modelscript/lmnl — LSP Services", () => {
  it("validates LMNL documents via validateLmnl", () => {
    const clean = validateLmnl(SONNET_SOURCE, "01-overlapping-sonnet.lmnl");
    assert.equal(clean.length, 0);

    const bad = validateLmnl("[l [n}1{m]}Hello{wrong]", "bad.lmnl");
    assert.ok(bad.some((d) => d.code === "LMNL2003"));
    assert.ok(bad.some((d) => d.code === "LMNL2002"));
    assert.ok(bad.some((d) => d.code === "LMNL2001"));
  });

  it("extracts range, milestone, and annotation symbols via getLmnlDocumentSymbols", () => {
    const symbols = getLmnlDocumentSymbols(SONNET_SOURCE, "01-overlapping-sonnet.lmnl");
    const names = symbols.map((s) => s.name);
    assert.ok(names.includes("[sonnet}"));
    assert.ok(names.includes("[lg}"));
    assert.ok(names.includes("[l}"));
    assert.ok(names.includes("[lb]"));

    const sonnetSym = symbols.find((s) => s.name === "[sonnet}");
    assert.ok(sonnetSym?.children?.some((c) => c.name === "[author}" && c.detail === "William Shakespeare"));
  });

  it("provides markdown hover documentation via getLmnlHover", () => {
    const lines = SONNET_SOURCE.split(/\r?\n/);
    const sonnetLine = lines.findIndex((l) => l.includes("[sonnet"));
    assert.ok(sonnetLine >= 0);

    const tagCol = lines[sonnetLine]!.indexOf("sonnet") + 1;
    const tagHover = getLmnlHover(SONNET_SOURCE, { line: sonnetLine, character: tagCol });
    assert.ok(tagHover);
    assert.ok(tagHover.contents.value.includes("sonnet"));

    const annCol = lines[sonnetLine]!.indexOf("author") + 1;
    const annHover = getLmnlHover(SONNET_SOURCE, { line: sonnetLine, character: annCol });
    assert.ok(annHover);
    assert.ok(annHover.contents.value.includes("author"));
  });

  it("provides LMNL tag and milestone completions via getLmnlCompletions", () => {
    const items = getLmnlCompletions(SONNET_SOURCE + "\n[", { line: 7, character: 1 });
    const labels = new Set(items.map((i) => i.label));
    assert.ok(labels.has("sonnet"));
    assert.ok(labels.has("lg"));
    assert.ok(labels.has("lb"));
    assert.ok(labels.has("pb"));
  });
});
