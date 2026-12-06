// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getPlankalkulCompletions,
  getPlankalkulDocumentSymbols,
  getPlankalkulHover,
  plankalkulIndexing,
  validatePlankalkul,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

const MAX2_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-max-of-two", "max2.pk"), "utf-8");
const FACT_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "02-factorial", "fact.plk"), "utf-8");

type IndexContext = Parameters<NonNullable<typeof plankalkulIndexing.indexFile>>[0];

describe("@modelscript/plankalkul — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates Plankalkul diagnostics via validatePlankalkul", () => {
    const cleanDiags = validatePlankalkul(MAX2_SOURCE, "max2.pk");
    const errors = cleanDiags.filter((d) => d.severity === 1);
    assert.equal(errors.length, 0);

    const badDiags = validatePlankalkul("P1 bad(V0[:S1.16]) => R0[:S1.16]\n  V9 => R0\nFin", "bad.pk");
    assert.ok(badDiags.some((d) => d.code === "PLK2002" && d.severity === 1));
  });

  it("extracts hierarchical document symbols via getPlankalkulDocumentSymbols", () => {
    const maxSymbols = getPlankalkulDocumentSymbols(MAX2_SOURCE, "max2.pk");
    assert.equal(maxSymbols.length, 1);
    const root = maxSymbols[0];
    assert.ok(root);
    assert.equal(root.name, "max2");
    const planSym = (root.children ?? []).find((c) => c.name === "max2");
    assert.ok(planSym);
    const varNames = (planSym.children ?? []).map((c) => c.name);
    assert.ok(varNames.includes("V0"));
    assert.ok(varNames.includes("V1"));
    assert.ok(varNames.includes("R0"));

    const factSymbols = getPlankalkulDocumentSymbols(FACT_SOURCE, "fact.plk");
    const factPlan = (factSymbols[0]?.children ?? []).find((c) => c.name === "factorial");
    assert.ok(factPlan);
    const factVars = (factPlan.children ?? []).map((c) => c.name);
    assert.ok(factVars.includes("Z0"));
    assert.ok(factVars.includes("Z1"));
  });

  it("provides markdown hover documentation via getPlankalkulHover", () => {
    // Hover over `P1` on line 1
    const p1Hover = getPlankalkulHover(MAX2_SOURCE, { line: 1, character: 1 }, "max2.pk");
    assert.ok(p1Hover);
    assert.ok(p1Hover.contents.value.includes("P1"));

    // Hover over `max2` on line 1
    const planHover = getPlankalkulHover(MAX2_SOURCE, { line: 1, character: 5 }, "max2.pk");
    assert.ok(planHover);
    assert.ok(planHover.contents.value.includes("max2"));

    // Hover over `V0` on line 1
    const v0Hover = getPlankalkulHover(MAX2_SOURCE, { line: 1, character: 9 }, "max2.pk");
    assert.ok(v0Hover);
    assert.ok(v0Hover.contents.value.includes("Vorwert"));

    // Hover over `Fin` on line 5
    const finHover = getPlankalkulHover(MAX2_SOURCE, { line: 5, character: 1 }, "max2.pk");
    assert.ok(finHover);
    assert.ok(finHover.contents.value.includes("Fin"));
  });

  it("provides keyword, type, and symbol completions via getPlankalkulCompletions", () => {
    const items = getPlankalkulCompletions(FACT_SOURCE + "\n", { line: 6, character: 0 }, "fact.plk");
    const labels = new Set(items.map((i) => i.label));
    assert.ok(labels.has("Fin"));
    assert.ok(labels.has("W"));
    assert.ok(labels.has("S1.16"));
    assert.ok(labels.has("Z0"));
    assert.ok(labels.has("factorial"));

    const filtered = getPlankalkulCompletions(FACT_SOURCE + "Fi", { line: 6, character: 2 }, "fact.plk");
    assert.ok(filtered.some((i) => i.label === "Fin"));
    assert.ok(!filtered.some((i) => i.label === "W"));
  });

  it("supports UnifiedWorkspace indexing and negative collision checks via plankalkulIndexing", () => {
    assert.equal(plankalkulIndexing.canIndex("max2.pk", ""), true);
    assert.equal(plankalkulIndexing.canIndex("fact.plk", ""), true);
    assert.equal(plankalkulIndexing.canIndex("plan.plankalkul", ""), true);
    assert.equal(plankalkulIndexing.canIndex("snippet.txt", MAX2_SOURCE), true);
    assert.equal(plankalkulIndexing.canIndex("snippet.txt", FACT_SOURCE), true);

    // Negative collision checks
    assert.equal(plankalkulIndexing.canIndex("notes.txt", "hello world"), false);
    assert.equal(
      plankalkulIndexing.canIndex("pendulum.mo", "model Pendulum Real x; equation der(x) = -x; end Pendulum;"),
      false,
    );
    assert.equal(plankalkulIndexing.canIndex("deck.csmp", "TITLE TEST\nPARAM K=1\nDYNAMIC\nY=INTGRL(0,K)\nEND"), false);
    assert.equal(plankalkulIndexing.canIndex("euler.alg", "begin real x; x := 1.0; end"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const mockCtx = {
      uri: "fact.plk",
      text: FACT_SOURCE,
      setParsedModel(model: unknown) {
        parsedModel = model;
      },
      addSymbol(name: string) {
        added.push(name);
        return added.length;
      },
    } as unknown as IndexContext;

    plankalkulIndexing.indexFile?.(mockCtx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("factorial"));
    assert.ok(added.includes("V0"));
    assert.ok(added.includes("Z0"));
    assert.ok(added.includes("Z1"));
    assert.ok(added.includes("R0"));
  });
});
