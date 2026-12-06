// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getStrudlCompletions,
  getStrudlDocumentSymbols,
  getStrudlHover,
  strudlIndexing,
  validateStrudl,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

const PORTAL_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-portal-frame", "portal.strudl"), "utf-8");
const TRUSS_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "02-warren-truss", "truss.gti"), "utf-8");

type IndexContext = Parameters<NonNullable<typeof strudlIndexing.indexFile>>[0];

describe("@modelscript/strudl — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates STRUDL diagnostics via validateStrudl", () => {
    const cleanDiags = validateStrudl(PORTAL_SOURCE, "portal.strudl");
    assert.equal(cleanDiags.filter((d) => d.severity === 1).length, 0);

    const bad = [
      "STRUDL 'BAD' 'NO SUPPORTS'",
      "JOINT COORDINATES",
      "  1 0.0 0.0",
      "  2 10.0 0.0",
      "MEMBER INCIDENCES",
      "  1 1 2",
    ].join("\n");
    const badDiags = validateStrudl(bad, "bad.strudl");
    assert.ok(badDiags.some((d) => d.code === "STR3003" && d.severity === 1));
    assert.ok(badDiags.some((d) => d.code === "STR4001" && d.severity === 2));
  });

  it("extracts hierarchical document symbols via getStrudlDocumentSymbols", () => {
    const symbols = getStrudlDocumentSymbols(PORTAL_SOURCE, "portal.strudl");
    assert.equal(symbols.length, 1);
    const root = symbols[0];
    assert.ok(root);
    assert.equal(root.name, "PORTAL");

    const childNames = (root.children ?? []).map((c) => c.name);
    assert.ok(childNames.includes("Joint 1"));
    assert.ok(childNames.includes("Joint 4"));
    assert.ok(childNames.includes("Member 1"));
    assert.ok(childNames.includes("Member 3"));
    assert.ok(childNames.includes("E"));
    assert.ok(childNames.includes("Loading 1"));
  });

  it("provides markdown hover documentation via getStrudlHover", () => {
    const strudlHover = getStrudlHover(PORTAL_SOURCE, { line: 0, character: 2 }, "portal.strudl");
    assert.ok(strudlHover);
    assert.ok(strudlHover.contents.value.includes("STRUDL"));

    const stiffHover = getStrudlHover(PORTAL_SOURCE, { line: 17, character: 3 }, "portal.strudl");
    assert.ok(stiffHover);
    assert.ok(stiffHover.contents.value.includes("STIFFNESS ANALYSIS"));

    const eHover = getStrudlHover(PORTAL_SOURCE, { line: 13, character: 2 }, "portal.strudl");
    assert.ok(eHover);
    assert.ok(eHover.contents.value.includes("Young's modulus"));
  });

  it("provides keyword and symbol completions via getStrudlCompletions", () => {
    const allItems = getStrudlCompletions(PORTAL_SOURCE.trimEnd() + "\n", { line: 20, character: 0 }, "portal.strudl");
    const labels = new Set(allItems.map((i) => i.label));
    assert.ok(labels.has("STRUDL"));
    assert.ok(labels.has("JOINT COORDINATES"));
    assert.ok(labels.has("MEMBER INCIDENCES"));
    assert.ok(labels.has("STIFFNESS ANALYSIS"));

    const filtered = getStrudlCompletions(
      PORTAL_SOURCE.trimEnd() + "\nSTIFF",
      { line: 20, character: 5 },
      "portal.strudl",
    );
    assert.ok(filtered.some((i) => i.label === "STIFFNESS ANALYSIS"));
    assert.ok(!filtered.some((i) => i.label === "FINISH"));
  });

  it("supports UnifiedWorkspace indexing and negative collision checks via strudlIndexing", () => {
    assert.equal(strudlIndexing.canIndex("portal.strudl", ""), true);
    assert.equal(strudlIndexing.canIndex("truss.gti", ""), true);
    assert.equal(strudlIndexing.canIndex("unknown.txt", PORTAL_SOURCE), true);
    assert.equal(strudlIndexing.canIndex("unknown.txt", TRUSS_SOURCE), true);

    // Negative collision checks
    assert.equal(strudlIndexing.canIndex("notes.txt", "hello world"), false);
    assert.equal(
      strudlIndexing.canIndex("pendulum.mo", "model Pendulum Real x; equation der(x) = -x; end Pendulum;"),
      false,
    );
    assert.equal(strudlIndexing.canIndex("deck.csmp", "TITLE TEST\nPARAM K=1\nDYNAMIC\nY=INTGRL(0,K)\nEND"), false);
    assert.equal(strudlIndexing.canIndex("partial.txt", "STRUDL 'ONLY_HEADER'\nFINISH"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const mockCtx = {
      uri: "truss.gti",
      text: TRUSS_SOURCE,
      setParsedModel(model: unknown) {
        parsedModel = model;
      },
      addSymbol(name: string) {
        added.push(name);
        return added.length;
      },
    } as unknown as IndexContext;

    strudlIndexing.indexFile?.(mockCtx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("TRUSS1"));
    assert.ok(added.includes("Joint 1"));
    assert.ok(added.includes("Member 1"));
    assert.ok(added.includes("E"));
  });
});
