// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getIdlCompletions, getIdlDocumentSymbols, getIdlHover, idlIndexing, validateIdl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLANCK_SRC = fs.readFileSync(path.resolve(__dirname, "../examples/01-blackbody-planck/planck.pro"), "utf-8");
const NDVI_SRC = fs.readFileSync(path.resolve(__dirname, "../examples/02-ndvi-grid/ndvi.idl"), "utf-8");

describe("@modelscript/idl — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates diagnostics via validateIdl", () => {
    const cleanDiags = validateIdl(PLANCK_SRC, "planck.pro");
    assert.equal(cleanDiags.filter((d) => d.severity === 1).length, 0);

    const errDiags = validateIdl("PRO bad, x\n  y = missing_sym + x\nEND\n", "bad.pro");
    assert.ok(errDiags.some((d) => d.code === "IDL2002"));
  });

  it("extracts hierarchical document symbols via getIdlDocumentSymbols", () => {
    const planckSymbols = getIdlDocumentSymbols(PLANCK_SRC, "planck.pro");
    assert.equal(planckSymbols.length, 1);
    const root = planckSymbols[0]!;
    assert.equal(root.name, "IDL Planck Blackbody Curve");

    const procSym = root.children?.find((c) => c.name === "planck_spectrum");
    assert.ok(procSym);
    const procChildNames = (procSym.children ?? []).map((c) => c.name);
    assert.ok(procChildNames.includes("h"));
    assert.ok(procChildNames.includes("rad"));

    const ndviSymbols = getIdlDocumentSymbols(NDVI_SRC, "ndvi.idl");
    const fnSym = ndviSymbols[0]?.children?.find((c) => c.name === "compute_ndvi");
    assert.ok(fnSym);
    assert.ok((fnSym.children ?? []).some((c) => c.name === "ndvi"));
  });

  it("provides hover documentation for IDL keywords, intrinsics, and user symbols", () => {
    // Line 1 (0-indexed): "PRO planck_spectrum, temp, lambda_um, rad"
    const proHover = getIdlHover(PLANCK_SRC, { line: 1, character: 1 });
    assert.ok(proHover);
    assert.ok(proHover.contents.value.includes("PRO"));

    // Line 6 (0-indexed): "  rad = (2.0 * h * c^2) / (wl^5 * (EXP((h * c) / (wl * k * temp)) - 1.0))"
    const expHover = getIdlHover(PLANCK_SRC, { line: 6, character: 35 });
    assert.ok(expHover);
    assert.ok(expHover.contents.value.includes("EXP"));

    const radHover = getIdlHover(PLANCK_SRC, { line: 6, character: 3 });
    assert.ok(radHover);
    assert.ok(radHover.contents.value.includes("rad"));
  });

  it("provides IDL keyword, intrinsic, and variable completions via getIdlCompletions", () => {
    const allItems = getIdlCompletions(PLANCK_SRC, { line: 7, character: 0 });
    const labels = new Set(allItems.map((i) => i.label));
    assert.ok(labels.has("PRO"));
    assert.ok(labels.has("FINDGEN"));
    assert.ok(labels.has("FLTARR"));
    assert.ok(labels.has("DBLARR"));
    assert.ok(labels.has("rad"));

    const filtered = getIdlCompletions(PLANCK_SRC + "\nFL", { line: 8, character: 2 });
    assert.ok(filtered.some((i) => i.label === "FLTARR"));
  });

  it("supports UnifiedWorkspace indexing and negative collision checks via idlIndexing.canIndex", () => {
    assert.equal(idlIndexing.canIndex("planck.pro", ""), true);
    assert.equal(idlIndexing.canIndex("ndvi.idl", ""), true);
    assert.equal(idlIndexing.canIndex("snippet.txt", "PRO test, x\n  y = x + 1\nEND"), true);
    assert.equal(idlIndexing.canIndex("snippet.txt", "FUNCTION f, x\n  IF x GT 0 THEN y = 1\nENDIF"), true);

    // Negative collision checks
    assert.equal(idlIndexing.canIndex("model.mo", "model Pendulum Real x; equation der(x) = 1; end Pendulum;"), false);
    assert.equal(idlIndexing.canIndex("app.ts", "export function compute(x: number) { return x + 1; }"), false);
    assert.equal(idlIndexing.canIndex("notes.txt", "plain English prose without IDL blocks"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const mockCtx: DslIndexFileContext = {
      uri: "planck.pro",
      text: PLANCK_SRC,
      extension: ".pro",
      language: "idl",
      emitSymbol: () => added.length + 1,
      addSymbol(name: string) {
        added.push(name);
        return added.length;
      },
      getFileIndex: () => ({}),
      setParsedModel<T>(model: T) {
        parsedModel = model;
      },
      getParsedModel: () => undefined,
      getDocumentText: () => undefined,
      listDocumentUris: () => [],
      findCompanionUri: () => undefined,
    };

    idlIndexing.indexFile?.(mockCtx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("IDL Planck Blackbody Curve"));
    assert.ok(added.includes("planck_spectrum"));
    assert.ok(added.includes("rad"));
  });
});
