// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getLpfCompletions, getLpfDocumentSymbols, getLpfHover, validateLpf } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE = fs.readFileSync(path.resolve(__dirname, "../examples/mediterranean-places.lpf.json"), "utf-8");

describe("@modelscript/lpf LSP", () => {
  it("validateLpf returns zero diagnostics on valid sample", () => {
    assert.deepEqual(validateLpf(SAMPLE), []);
  });

  it("getLpfDocumentSymbols extracts FeatureCollection and historical place Features", () => {
    const symbols = getLpfDocumentSymbols(SAMPLE);
    assert.equal(symbols.length, 1);
    assert.equal(symbols[0]?.name, "FeatureCollection");
    const children = symbols[0]?.children ?? [];
    assert.equal(children.length, 2);
    assert.equal(children[0]?.name, "Constantinople");
    assert.equal(children[1]?.name, "Rome");
  });

  it("getLpfHover returns field documentation and feature details", () => {
    const lines = SAMPLE.split("\n");
    const timespansLine = lines.findIndex((l) => l.includes('"timespans"'));
    const timespansChar = (lines[timespansLine] ?? "").indexOf("timespans") + 2;
    const hoverKey = getLpfHover(SAMPLE, { line: timespansLine, character: timespansChar });
    assert.ok(hoverKey);
    assert.match(hoverKey.contents.value, /LPF Field.*"timespans"/);

    const titleLine = lines.findIndex((l) => l.includes('"Constantinople"'));
    const titleChar = (lines[titleLine] ?? "").indexOf("Constantinople") + 3;
    const hoverFeature = getLpfHover(SAMPLE, { line: titleLine, character: titleChar });
    assert.ok(hoverFeature);
    assert.match(hoverFeature.contents.value, /Constantinople/);
    assert.match(hoverFeature.contents.value, /pleiades/);
  });

  it("getLpfCompletions returns GeoJSON-T / LPF field suggestions", () => {
    const all = getLpfCompletions(SAMPLE, { line: 0, character: 0 });
    assert.ok(all.some((c) => c.label === '"when"'));
    assert.ok(all.some((c) => c.label === '"timespans"'));

    const filtered = getLpfCompletions('{"wh', { line: 0, character: 4 });
    assert.ok(filtered.some((c) => c.label === '"when"'));
    assert.ok(!filtered.some((c) => c.label === '"geometry"'));
  });
});
