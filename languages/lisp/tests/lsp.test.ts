// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getLispCompletions, getLispDocumentSymbols, getLispHover, lispIndexing, validateLisp } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

const POLY_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-horner-poly", "poly.lsp"), "utf-8");
const HARMONIC_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "02-macsyma-ode", "harmonic.mac"), "utf-8");

type IndexContext = Parameters<NonNullable<typeof lispIndexing.indexFile>>[0];

describe("@modelscript/lisp — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates LISP 1.5 and Macsyma sources via validateLisp", () => {
    const polyDiags = validateLisp(POLY_SOURCE, "poly.lsp");
    assert.equal(polyDiags.filter((d) => d.severity === 1).length, 0);

    const harmonicDiags = validateLisp(HARMONIC_SOURCE, "harmonic.mac");
    assert.equal(harmonicDiags.filter((d) => d.severity === 1).length, 0);

    const badDiags = validateLisp("(DEFUN BAD (X) (+ X NO-SUCH-SYM))", "bad.lsp");
    assert.ok(badDiags.some((d) => d.code === "LISP2002" && d.severity === 1));
  });

  it("extracts hierarchical document symbols via getLispDocumentSymbols", () => {
    const polySymbols = getLispDocumentSymbols(POLY_SOURCE, "poly.lsp");
    assert.equal(polySymbols.length, 1);
    const polyRoot = polySymbols[0];
    assert.ok(polyRoot);
    assert.equal(polyRoot.name, "poly");
    const polyNames = (polyRoot.children ?? []).map((c) => c.name);
    assert.ok(polyNames.includes("A0"));
    assert.ok(polyNames.includes("A1"));
    assert.ok(polyNames.includes("A2"));
    assert.ok(polyNames.includes("EVAL-POLY"));

    const fnSym = (polyRoot.children ?? []).find((c) => c.name === "EVAL-POLY");
    assert.ok(fnSym);
    assert.ok((fnSym.children ?? []).some((c) => c.name === "X"));

    const harmonicSymbols = getLispDocumentSymbols(HARMONIC_SOURCE, "harmonic.mac");
    const harmonicRoot = harmonicSymbols[0];
    assert.ok(harmonicRoot);
    const harmonicNames = (harmonicRoot.children ?? []).map((c) => c.name);
    assert.ok(harmonicNames.includes("omega"));
    assert.ok(harmonicNames.includes("eq"));
    assert.ok(harmonicNames.includes("sol"));
  });

  it("provides markdown hover documentation via getLispHover", () => {
    // Hover over DEFUN on line 4 (`(DEFUN EVAL-POLY (X)`)
    const defunHover = getLispHover(POLY_SOURCE, { line: 4, character: 2 }, "poly.lsp");
    assert.ok(defunHover);
    assert.ok(defunHover.contents.value.includes("DEFUN"));

    // Hover over EVAL-POLY on line 4
    const fnHover = getLispHover(POLY_SOURCE, { line: 4, character: 10 }, "poly.lsp");
    assert.ok(fnHover);
    assert.ok(fnHover.contents.value.includes("EVAL-POLY"));

    // Hover over diff on line 3 (`eq : 'diff(x, t, 2) + omega^2 * x = 0;`)
    const diffHover = getLispHover(HARMONIC_SOURCE, { line: 3, character: 7 }, "harmonic.mac");
    assert.ok(diffHover);
    assert.ok(diffHover.contents.value.includes("diff"));
  });

  it("provides keyword, CAS builtin, and symbol completions via getLispCompletions", () => {
    const items = getLispCompletions(POLY_SOURCE + "\n", { line: 6, character: 0 }, "poly.lsp");
    const labels = new Set(items.map((i) => i.label));
    assert.ok(labels.has("DEFUN"));
    assert.ok(labels.has("SETQ"));
    assert.ok(labels.has("diff"));
    assert.ok(labels.has("EVAL-POLY"));
    assert.ok(labels.has("A0"));

    const filtered = getLispCompletions(POLY_SOURCE.trimEnd() + "\nDEF", { line: 6, character: 3 }, "poly.lsp");
    assert.ok(filtered.some((i) => i.label === "DEFUN"));
    assert.ok(!filtered.some((i) => i.label === "SETQ"));
  });

  it("supports UnifiedWorkspace indexing and negative collision checks via lispIndexing", () => {
    assert.equal(lispIndexing.canIndex("poly.lsp", ""), true);
    assert.equal(lispIndexing.canIndex("eval.lisp", ""), true);
    assert.equal(lispIndexing.canIndex("harmonic.mac", ""), true);
    assert.equal(lispIndexing.canIndex("ode.max", ""), true);
    assert.equal(lispIndexing.canIndex("snippet.txt", POLY_SOURCE), true);
    assert.equal(lispIndexing.canIndex("snippet.txt", HARMONIC_SOURCE), true);
    assert.equal(lispIndexing.canIndex("snippet.txt", "y : integrate(x^2, x);"), true);

    // Negative collision checks
    assert.equal(lispIndexing.canIndex("notes.txt", "hello world"), false);
    assert.equal(
      lispIndexing.canIndex("pendulum.mo", "model Pendulum Real x; equation der(x) = -x; end Pendulum;"),
      false,
    );
    assert.equal(lispIndexing.canIndex("deck.csmp", "TITLE TEST\nPARAM K=1\nDYNAMIC\nY=INTGRL(0,K)\nEND"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const mockCtx = {
      uri: "poly.lsp",
      text: POLY_SOURCE,
      setParsedModel(model: unknown) {
        parsedModel = model;
      },
      addSymbol(name: string) {
        added.push(name);
        return added.length;
      },
    } as unknown as IndexContext;

    lispIndexing.indexFile?.(mockCtx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("poly"));
    assert.ok(added.includes("EVAL-POLY"));
    assert.ok(added.includes("A0"));
    assert.ok(added.includes("X"));
  });
});
