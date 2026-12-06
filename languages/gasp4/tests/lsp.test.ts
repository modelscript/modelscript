// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  gasp4Indexing,
  getGasp4Completions,
  getGasp4DocumentSymbols,
  getGasp4Hover,
  validateGasp4,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/gasp4 — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates diagnostics via validateGasp4", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-soaking-pit", "soaking_pit.gasp"), "utf8");
    const clean = validateGasp4(src, "soaking_pit.gasp");
    assert.equal(clean.filter((d) => d.severity === 1).length, 0);

    const invalid = validateGasp4("SUBROUTINE STATE\nDD(1) = UNKNOWN_PARAM\n");
    assert.ok(invalid.some((d) => d.code === "GASP42002"));
    assert.ok(invalid.some((d) => d.code === "GASP43002"));
  });

  it("extracts hierarchical document symbols via getGasp4DocumentSymbols", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-soaking-pit", "soaking_pit.gasp"), "utf8");
    const symbols = getGasp4DocumentSymbols(src, "soaking_pit.gasp");
    assert.equal(symbols.length, 1);
    const root = symbols[0]!;
    assert.equal(root.name, "GASP IV COMBINED CONTINUOUS/DISCRETE MODEL");
    assert.ok(root.children && root.children.length >= 4);

    const names = root.children.map((c) => c.name);
    assert.ok(names.includes("TA"));
    assert.ok(names.includes("KHEAT"));
    assert.ok(names.includes("SUBROUTINE STATE"));
    assert.ok(names.includes("SUBROUTINE SCOND"));
  });

  it("provides hover documentation via getGasp4Hover", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-soaking-pit", "soaking_pit.gasp"), "utf8");
    const hoverParam = getGasp4Hover(src, { line: 2, character: 13 });
    assert.ok(hoverParam);
    assert.ok(hoverParam.contents.value.includes("TA"));

    const hoverState = getGasp4Hover(src, { line: 1, character: 18 });
    assert.ok(hoverState);
    assert.ok(hoverState.contents.value.includes("STATE"));
  });

  it("provides keyword and symbol completions via getGasp4Completions", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-soaking-pit", "soaking_pit.gasp"), "utf8");
    const items = getGasp4Completions(src + "\n", { line: 12, character: 0 });
    const labels = new Set(items.map((i) => i.label));
    assert.ok(labels.has("SUBROUTINE"));
    assert.ok(labels.has("SS"));
    assert.ok(labels.has("DD"));
    assert.ok(labels.has("TA"));

    const filtered = getGasp4Completions(src + "\nKH", { line: 12, character: 2 });
    assert.ok(filtered.some((i) => i.label === "KHEAT"));
  });

  it("supports UnifiedWorkspace indexing and negative collision checks via gasp4Indexing", () => {
    assert.equal(gasp4Indexing.canIndex("soaking_pit.gasp", ""), true);
    assert.equal(gasp4Indexing.canIndex("tanker.g4", ""), true);
    assert.equal(gasp4Indexing.canIndex("deck.txt", "SUBROUTINE STATE\nDD(1) = 1.0\nEND\n"), true);
    assert.equal(gasp4Indexing.canIndex("deck.txt", "SUBROUTINE SCOND\nRETURN\nEND\n"), true);
    assert.equal(gasp4Indexing.canIndex("deck.txt", "SS(1) = 10.0\n"), true);
    assert.equal(gasp4Indexing.canIndex("notes.txt", "hello world"), false);
    assert.equal(gasp4Indexing.canIndex("model.slam", "NETWORK;\nDD(1) = 1.0;\nENDNETWORK;\nFIN;\n"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const ctx: DslIndexFileContext = {
      uri: "soaking_pit.gasp",
      text: fs.readFileSync(path.join(EXAMPLES_DIR, "01-soaking-pit", "soaking_pit.gasp"), "utf8"),
      extension: ".gasp",
      language: "gasp4",
      emitSymbol() {
        return added.length;
      },
      addSymbol(name: string) {
        added.push(name);
        return added.length;
      },
      getFileIndex() {
        return {};
      },
      setParsedModel(model: unknown) {
        parsedModel = model;
      },
      getParsedModel() {
        return undefined;
      },
      getDocumentText() {
        return undefined;
      },
      listDocumentUris() {
        return [];
      },
      findCompanionUri() {
        return undefined;
      },
    };

    gasp4Indexing.indexFile(ctx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("STATE"));
    assert.ok(added.includes("SCOND"));
    assert.ok(added.includes("TA"));
    assert.ok(added.includes("SS(1)"));
    assert.ok(added.includes("DD(1)"));
  });
});
