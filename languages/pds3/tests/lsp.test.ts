// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getPds3Completions, getPds3DocumentSymbols, getPds3Hover, pds3Indexing, validatePds3 } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

const VIKING_SRC = fs.readFileSync(path.join(EXAMPLES_DIR, "01-viking-image", "viking.lbl"), "utf-8");
const MOLA_SRC = fs.readFileSync(path.join(EXAMPLES_DIR, "02-mgs-mola", "mola.odl"), "utf-8");

type IndexContext = Parameters<NonNullable<typeof pds3Indexing.indexFile>>[0];

describe("@modelscript/pds3 — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates PDS3 labels via validatePds3", () => {
    const clean = validatePds3(VIKING_SRC, "viking.lbl");
    assert.equal(clean.filter((d) => d.severity === 1).length, 0);

    const bad = validatePds3("TARGET_NAME = MARS\nOBJECT = IMAGE\n  LINES = 10\n", "bad.lbl");
    assert.ok(bad.some((d) => d.code === "PDS33002" && d.severity === 1));
    assert.ok(bad.some((d) => d.code === "PDS31002" && d.severity === 1));
  });

  it("extracts hierarchical document symbols via getPds3DocumentSymbols", () => {
    const syms = getPds3DocumentSymbols(VIKING_SRC, "viking.lbl");
    assert.equal(syms.length, 1);
    const root = syms[0];
    assert.ok(root);
    assert.equal(root.name, "viking.lbl");

    const imageSym = (root.children ?? []).find((c) => c.name === "IMAGE");
    assert.ok(imageSym);
    assert.ok((imageSym.children ?? []).some((c) => c.name === "LINES"));
    assert.ok((imageSym.children ?? []).some((c) => c.name === "SAMPLE_BITS"));
  });

  it("provides markdown hover documentation via getPds3Hover", () => {
    const verHover = getPds3Hover(VIKING_SRC, { line: 0, character: 4 }, "viking.lbl");
    assert.ok(verHover);
    assert.ok(verHover.contents.value.includes("PDS_VERSION_ID"));

    const slantHover = getPds3Hover(VIKING_SRC, { line: 5, character: 3 }, "viking.lbl");
    assert.ok(slantHover);
    assert.ok(slantHover.contents.value.includes("1850.5"));
    assert.ok(slantHover.contents.value.includes("KM"));

    const groupHover = getPds3Hover(MOLA_SRC, { line: 3, character: 10 }, "mola.odl");
    assert.ok(groupHover);
    assert.ok(groupHover.contents.value.includes("CALIBRATION"));
  });

  it("provides keyword and symbol completions via getPds3Completions", () => {
    const all = getPds3Completions(VIKING_SRC + "\n", { line: 13, character: 0 }, "viking.lbl");
    const labels = new Set(all.map((i) => i.label));
    assert.ok(labels.has("PDS_VERSION_ID"));
    assert.ok(labels.has("OBJECT"));
    assert.ok(labels.has("END_OBJECT"));
    assert.ok(labels.has("SLANT_DISTANCE"));

    const filtered = getPds3Completions(VIKING_SRC.trimEnd() + "\nEND_", { line: 13, character: 4 }, "viking.lbl");
    assert.ok(filtered.some((i) => i.label === "END_OBJECT"));
    assert.ok(filtered.some((i) => i.label === "END_GROUP"));
    assert.ok(!filtered.some((i) => i.label === "TARGET_NAME"));
  });

  it("supports UnifiedWorkspace indexing and negative collision checks via pds3Indexing", () => {
    assert.equal(pds3Indexing.canIndex("viking.lbl", ""), true);
    assert.equal(pds3Indexing.canIndex("product.pds", ""), true);
    assert.equal(pds3Indexing.canIndex("mola.odl", ""), true);
    assert.equal(pds3Indexing.canIndex("attached.txt", VIKING_SRC), true);

    // Negative collision checks
    assert.equal(pds3Indexing.canIndex("notes.txt", "hello world"), false);
    assert.equal(
      pds3Indexing.canIndex("pendulum.mo", "model Pendulum Real x; equation der(x) = -x; end Pendulum;"),
      false,
    );
    assert.equal(
      pds3Indexing.canIndex("orbit.oem", "CCSDS_OEM_VERS = 2.0\nMETA_START\nOBJECT_NAME = MARS\nMETA_STOP"),
      false,
    );

    const added: string[] = [];
    let parsedModel: unknown = null;
    const mockCtx: IndexContext = {
      uri: "mola.odl",
      text: MOLA_SRC,
      extension: ".odl",
      language: "pds3",
      emitSymbol: () => 1,
      addSymbol: (name: string) => {
        added.push(name);
        return added.length;
      },
      getFileIndex: () => ({}),
      setParsedModel: <T = unknown>(model: T) => {
        parsedModel = model;
      },
      getParsedModel: () => undefined,
      getDocumentText: () => undefined,
      listDocumentUris: () => [],
      findCompanionUri: () => undefined,
    };

    pds3Indexing.indexFile?.(mockCtx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("MOLA"));
    assert.ok(added.includes("CALIBRATION"));
    assert.ok(added.includes("LASER_WAVELENGTH"));
  });
});
