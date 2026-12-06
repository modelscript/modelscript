// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getTleCompletions, getTleDocumentSymbols, getTleHover, tleIndexing, validateTle } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

const ISS_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-iss-zarya", "iss.tle"), "utf-8");
const NOAA_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "02-noaa19", "noaa19.3le"), "utf-8");

type IndexContext = Parameters<NonNullable<typeof tleIndexing.indexFile>>[0];

describe("@modelscript/tle — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates TLE diagnostics via validateTle", () => {
    const cleanDiags = validateTle(ISS_SOURCE, "iss.tle");
    const errors = cleanDiags.filter((d) => d.severity === 1);
    assert.equal(errors.length, 0);

    const bad = [
      "BAD SAT",
      "1 25544U 98067A   24001.50000000  .00016717  00000-0  10270-3 0  9000",
      "2 25544  51.6416 247.4627 0006703 130.5360 325.0288 15.72125391563537",
    ].join("\n");
    const badDiags = validateTle(bad, "bad.tle");
    assert.ok(badDiags.some((d) => d.code === "TLE3001" && d.severity === 1));
  });

  it("extracts hierarchical document symbols via getTleDocumentSymbols", () => {
    const symbols = getTleDocumentSymbols(ISS_SOURCE, "iss.tle");
    assert.equal(symbols.length, 1);
    const root = symbols[0];
    assert.ok(root);
    assert.equal(root.name, "ISS (ZARYA)");

    const sat = root.children?.[0];
    assert.ok(sat);
    assert.equal(sat.name, "ISS (ZARYA)");
    const childNames = (sat.children ?? []).map((c) => c.name);
    assert.ok(childNames.includes("inclination"));
    assert.ok(childNames.includes("raan"));
    assert.ok(childNames.includes("eccentricity"));
    assert.ok(childNames.includes("meanMotion"));
  });

  it("provides column-aware markdown hover documentation via getTleHover", () => {
    // Hover over Line 0 satellite title
    const titleHover = getTleHover(ISS_SOURCE, { line: 0, character: 2 }, "iss.tle");
    assert.ok(titleHover);
    assert.ok(titleHover.contents.value.includes("ISS (ZARYA)"));

    // Hover over Line 1 BSTAR (cols 54-61 -> 0-based 53..60)
    const bstarHover = getTleHover(ISS_SOURCE, { line: 1, character: 56 }, "iss.tle");
    assert.ok(bstarHover);
    assert.ok(bstarHover.contents.value.includes("BSTAR"));

    // Hover over Line 2 inclination (cols 9-16 -> 0-based 8..15)
    const incHover = getTleHover(ISS_SOURCE, { line: 2, character: 11 }, "iss.tle");
    assert.ok(incHover);
    assert.ok(incHover.contents.value.includes("Inclination"));
    assert.ok(incHover.contents.value.includes("51.6416"));
  });

  it("provides template, classification, and satellite completions via getTleCompletions", () => {
    const base = ISS_SOURCE.trimEnd();
    const items = getTleCompletions(base + "\n", { line: 3, character: 0 }, "iss.tle");
    const labels = new Set(items.map((i) => i.label));
    assert.ok(labels.has("1 (TLE Line 1 Template)"));
    assert.ok(labels.has("2 (TLE Line 2 Template)"));
    assert.ok(labels.has("U"));
    assert.ok(labels.has("ISS (ZARYA)"));

    const filtered = getTleCompletions(base + "\n1", { line: 3, character: 1 }, "iss.tle");
    assert.ok(filtered.some((i) => i.label === "1 (TLE Line 1 Template)"));
    assert.ok(!filtered.some((i) => i.label === "2 (TLE Line 2 Template)"));
  });

  it("supports UnifiedWorkspace indexing and negative collision checks via tleIndexing", () => {
    assert.equal(tleIndexing.canIndex("iss.tle", ""), true);
    assert.equal(tleIndexing.canIndex("noaa19.3le", ""), true);
    assert.equal(tleIndexing.canIndex("catalog.txt", ISS_SOURCE), true);
    assert.equal(tleIndexing.canIndex("catalog.txt", NOAA_SOURCE), true);

    // Negative collision checks
    assert.equal(tleIndexing.canIndex("notes.txt", "hello world"), false);
    assert.equal(
      tleIndexing.canIndex("pendulum.mo", "model Pendulum Real x; equation der(x) = -x; end Pendulum;"),
      false,
    );
    assert.equal(tleIndexing.canIndex("euler.alg", "begin real y; y := 1.0; end"), false);
    assert.equal(tleIndexing.canIndex("deck.csmp", "TITLE TEST\nPARAM K=1\nDYNAMIC\nY=INTGRL(0,K)\nEND"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const mockCtx = {
      uri: "noaa19.3le",
      text: NOAA_SOURCE,
      setParsedModel(model: unknown) {
        parsedModel = model;
      },
      addSymbol(name: string) {
        added.push(name);
        return added.length;
      },
    } as unknown as IndexContext;

    tleIndexing.indexFile?.(mockCtx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("NOAA 19"));
    assert.ok(added.includes("inclination"));
    assert.ok(added.includes("eccentricity"));
    assert.ok(added.includes("meanMotion"));
  });
});
