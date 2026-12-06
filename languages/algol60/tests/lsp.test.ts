// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  algol60Indexing,
  getAlgol60Completions,
  getAlgol60DocumentSymbols,
  getAlgol60Hover,
  validateAlgol60,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

const EULER_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-euler-ode", "euler.alg"), "utf-8");
const NEWTON_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "02-newton-sqrt", "newton.a60"), "utf-8");

type IndexContext = Parameters<NonNullable<typeof algol60Indexing.indexFile>>[0];

describe("@modelscript/algol60 — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates ALGOL 60 diagnostics via validateAlgol60", () => {
    const cleanDiags = validateAlgol60(EULER_SOURCE, "euler.alg");
    const errors = cleanDiags.filter((d) => d.severity === 1);
    assert.equal(errors.length, 0);

    const badDiags = validateAlgol60("begin real a; a := missingVar + 1.0; end", "bad.alg");
    assert.ok(badDiags.some((d) => d.code === "ALG602002" && d.severity === 1));
  });

  it("extracts hierarchical document symbols via getAlgol60DocumentSymbols", () => {
    const eulerSymbols = getAlgol60DocumentSymbols(EULER_SOURCE, "euler.alg");
    assert.equal(eulerSymbols.length, 1);
    const eulerRoot = eulerSymbols[0];
    assert.ok(eulerRoot);
    assert.equal(eulerRoot.name, "euler");
    const eulerNames = (eulerRoot.children ?? []).map((c) => c.name);
    assert.ok(eulerNames.includes("y"));
    assert.ok(eulerNames.includes("dy"));
    assert.ok(eulerNames.includes("n"));

    const newtonSymbols = getAlgol60DocumentSymbols(NEWTON_SOURCE, "newton.a60");
    const newtonRoot = newtonSymbols[0];
    assert.ok(newtonRoot);
    const procSym = (newtonRoot.children ?? []).find((c) => c.name === "sqrt_nr");
    assert.ok(procSym);
    assert.ok((procSym.children ?? []).some((c) => c.name === "x"));
    assert.ok((procSym.children ?? []).some((c) => c.name === "g"));
  });

  it("provides markdown hover documentation via getAlgol60Hover", () => {
    // Hover over `begin` on line 0
    const beginHover = getAlgol60Hover(EULER_SOURCE, { line: 0, character: 2 }, "euler.alg");
    assert.ok(beginHover);
    assert.ok(beginHover.contents.value.includes("begin"));

    // Hover over `y` on line 2 (`  real y, dy, dt, t;`)
    const yHover = getAlgol60Hover(EULER_SOURCE, { line: 2, character: 7 }, "euler.alg");
    assert.ok(yHover);
    assert.ok(yHover.contents.value.includes("real"));

    // Hover over `sqrt_nr` on line 1 (`  real procedure sqrt_nr(x);`)
    const procHover = getAlgol60Hover(NEWTON_SOURCE, { line: 1, character: 18 }, "newton.a60");
    assert.ok(procHover);
    assert.ok(procHover.contents.value.includes("sqrt_nr"));
  });

  it("provides keyword, built-in, and symbol completions via getAlgol60Completions", () => {
    const base = EULER_SOURCE.trimEnd();
    const nextLine = base.split(/\r?\n/).length;
    const items = getAlgol60Completions(base + "\n", { line: nextLine, character: 0 }, "euler.alg");
    const labels = new Set(items.map((i) => i.label));
    assert.ok(labels.has("begin"));
    assert.ok(labels.has("procedure"));
    assert.ok(labels.has("sqrt"));
    assert.ok(labels.has("y"));

    const filtered = getAlgol60Completions(base + "\nbe", { line: nextLine, character: 2 }, "euler.alg");
    assert.ok(filtered.some((i) => i.label === "begin"));
    assert.ok(!filtered.some((i) => i.label === "end"));
  });

  it("supports UnifiedWorkspace indexing and negative collision checks via algol60Indexing", () => {
    assert.equal(algol60Indexing.canIndex("euler.alg", ""), true);
    assert.equal(algol60Indexing.canIndex("newton.a60", ""), true);
    assert.equal(algol60Indexing.canIndex("solver.algol", ""), true);
    assert.equal(algol60Indexing.canIndex("snippet.txt", EULER_SOURCE), true);
    assert.equal(algol60Indexing.canIndex("snippet.txt", NEWTON_SOURCE), true);

    // Negative collision checks
    assert.equal(algol60Indexing.canIndex("notes.txt", "hello world"), false);
    assert.equal(
      algol60Indexing.canIndex("pendulum.mo", "model Pendulum Real x; equation der(x) = -x; end Pendulum;"),
      false,
    );
    assert.equal(algol60Indexing.canIndex("deck.csmp", "TITLE TEST\nPARAM K=1\nDYNAMIC\nY=INTGRL(0,K)\nEND"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const mockCtx = {
      uri: "newton.a60",
      text: NEWTON_SOURCE,
      setParsedModel(model: unknown) {
        parsedModel = model;
      },
      addSymbol(name: string) {
        added.push(name);
        return added.length;
      },
    } as unknown as IndexContext;

    algol60Indexing.indexFile?.(mockCtx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("newton"));
    assert.ok(added.includes("sqrt_nr"));
    assert.ok(added.includes("x"));
    assert.ok(added.includes("g"));
  });
});
