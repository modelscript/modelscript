// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  gamessIndexing,
  getGamessCompletions,
  getGamessDocumentSymbols,
  getGamessHover,
  validateGamess,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

const WATER_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-water-rhf", "water.gms"), "utf-8");
const METHANE_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "02-methane-pm3", "methane.mop"), "utf-8");

type IndexContext = Parameters<NonNullable<typeof gamessIndexing.indexFile>>[0];

describe("@modelscript/gamess — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates GAMESS & MOPAC decks via validateGamess", () => {
    const waterDiags = validateGamess(WATER_SOURCE, "water.gms");
    assert.equal(waterDiags.filter((d) => d.severity === 1).length, 0);

    const methaneDiags = validateGamess(METHANE_SOURCE, "methane.mop");
    assert.equal(methaneDiags.filter((d) => d.severity === 1).length, 0);

    const badDiags = validateGamess(
      " $CONTRL SCFTYP=RHF ICHARG=0 MULT=1 $END\n $DATA\nBad\nC1\nXx 1.0 0 0 0\n $END",
      "bad.gms",
    );
    assert.ok(badDiags.some((d) => d.code === "GMS2002" && d.severity === 1));
  });

  it("extracts hierarchical document symbols via getGamessDocumentSymbols", () => {
    const waterSymbols = getGamessDocumentSymbols(WATER_SOURCE, "water.gms");
    assert.equal(waterSymbols.length, 1);
    const root = waterSymbols[0];
    assert.ok(root);
    assert.equal(root.name, "water");
    const groupNames = (root.children ?? []).map((c) => c.name);
    assert.ok(groupNames.includes("$CONTRL"));
    assert.ok(groupNames.includes("$DATA"));

    const dataSym = (root.children ?? []).find((c) => c.name === "$DATA");
    assert.ok(dataSym);
    assert.ok((dataSym.children ?? []).some((c) => c.name === "O1"));
    assert.ok((dataSym.children ?? []).some((c) => c.name === "H2"));

    const methaneSymbols = getGamessDocumentSymbols(METHANE_SOURCE, "methane.mop");
    const mRoot = methaneSymbols[0];
    assert.ok(mRoot);
    assert.ok((mRoot.children ?? []).some((c) => c.name === "PM3"));
    assert.ok((mRoot.children ?? []).some((c) => c.name === "C1"));
  });

  it("provides markdown hover documentation via getGamessHover", () => {
    const contrlHover = getGamessHover(WATER_SOURCE, { line: 1, character: 3 }, "water.gms");
    assert.ok(contrlHover);
    assert.ok(contrlHover.contents.value.includes("$CONTRL"));

    const scfHover = getGamessHover(WATER_SOURCE, { line: 1, character: 11 }, "water.gms");
    assert.ok(scfHover);
    assert.ok(scfHover.contents.value.includes("SCFTYP"));

    const oxHover = getGamessHover(WATER_SOURCE, { line: 8, character: 0 }, "water.gms");
    assert.ok(oxHover);
    assert.ok(oxHover.contents.value.includes("Oxygen"));

    const pm3Hover = getGamessHover(METHANE_SOURCE, { line: 0, character: 1 }, "methane.mop");
    assert.ok(pm3Hover);
    assert.ok(pm3Hover.contents.value.includes("PM3"));
  });

  it("provides completions via getGamessCompletions", () => {
    const allItems = getGamessCompletions(WATER_SOURCE, { line: 0, character: 0 }, "water.gms");
    const labels = new Set(allItems.map((i) => i.label));
    assert.ok(labels.has("$CONTRL"));
    assert.ok(labels.has("SCFTYP"));
    assert.ok(labels.has("PM3"));

    const filtered = getGamessCompletions("$CO", { line: 0, character: 3 }, "water.gms");
    assert.ok(filtered.some((i) => i.label === "$CONTRL"));
    assert.ok(!filtered.some((i) => i.label === "PM3"));
  });

  it("supports UnifiedWorkspace indexing and negative collision checks via gamessIndexing", () => {
    assert.equal(gamessIndexing.canIndex("water.gms", ""), true);
    assert.equal(gamessIndexing.canIndex("methane.mop", ""), true);
    assert.equal(gamessIndexing.canIndex("geom.zmat", ""), true);
    assert.equal(gamessIndexing.canIndex("snippet.txt", WATER_SOURCE), true);
    assert.equal(gamessIndexing.canIndex("snippet.txt", METHANE_SOURCE), true);
    assert.equal(gamessIndexing.canIndex("snippet.txt", "AM1 PRECISE"), true);
    assert.equal(gamessIndexing.canIndex("snippet.txt", "MNDO CHARGE=0"), true);

    // Negative collision checks
    assert.equal(gamessIndexing.canIndex("notes.txt", "hello world"), false);
    assert.equal(
      gamessIndexing.canIndex("pendulum.mo", "model Pendulum Real x; equation der(x) = -x; end Pendulum;"),
      false,
    );
    assert.equal(gamessIndexing.canIndex("euler.alg", "begin real y; y := 1.0; end"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const mockCtx = {
      uri: "water.gms",
      text: WATER_SOURCE,
      setParsedModel(model: unknown) {
        parsedModel = model;
      },
      addSymbol(name: string) {
        added.push(name);
        return added.length;
      },
    } as unknown as IndexContext;

    gamessIndexing.indexFile?.(mockCtx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("water"));
    assert.ok(added.includes("$CONTRL"));
    assert.ok(added.includes("SCFTYP"));
    assert.ok(added.includes("O1"));
  });
});
