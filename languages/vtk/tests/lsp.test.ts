// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DslIndexFileContext } from "@modelscript/dsl";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { getVtkCompletions, getVtkDocumentSymbols, getVtkHover, validateVtk, vtkIndexing } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/vtk — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates clean and erroneous VTK documents via validateVtk", () => {
    const plate = fs.readFileSync(path.join(EXAMPLES_DIR, "01-quad-plate", "plate.vtk"), "utf-8");
    assert.equal(validateVtk(plate, "plate.vtk").length, 0);

    const badDiags = validateVtk("BAD HEADER\nTitle\nASCII\n", "bad.vtk");
    assert.ok(badDiags.some((d) => d.code === "VTK1002"));
    assert.ok(badDiags.some((d) => d.code === "VTK2002"));
  });

  it("extracts hierarchical document symbols via getVtkDocumentSymbols", () => {
    const plate = fs.readFileSync(path.join(EXAMPLES_DIR, "01-quad-plate", "plate.vtk"), "utf-8");
    const symbols = getVtkDocumentSymbols(plate, "plate.vtk");
    assert.equal(symbols.length, 1);

    const root = symbols[0]!;
    assert.equal(root.name, "2D Quad Plate Mesh");
    const childNames = (root.children ?? []).map((c) => c.name);
    assert.ok(childNames.includes("POLYDATA"));
    assert.ok(childNames.includes("POINTS"));
    assert.ok(childNames.includes("POLYGONS"));
    assert.ok(childNames.includes("temperature"));
  });

  it("provides hover documentation and prefix completions", () => {
    const plate = fs.readFileSync(path.join(EXAMPLES_DIR, "01-quad-plate", "plate.vtk"), "utf-8");

    // Line 3: "DATASET POLYDATA"
    const hoverDataset = getVtkHover(plate, { line: 3, character: 2 }, "plate.vtk");
    assert.ok(hoverDataset);
    assert.ok(hoverDataset.contents.value.includes("DATASET"));

    // Line 12: "SCALARS temperature float 1"
    const hoverField = getVtkHover(plate, { line: 12, character: 10 }, "plate.vtk");
    assert.ok(hoverField);
    assert.ok(hoverField.contents.value.includes("temperature"));

    const completions = getVtkCompletions(plate + "\nPOLY", { line: 15, character: 4 }, "plate.vtk");
    const labels = completions.map((c) => c.label);
    assert.ok(labels.includes("POLYDATA"));
    assert.ok(labels.includes("POLYGONS"));
  });

  it("supports UnifiedWorkspace indexing and content sniffing via vtkIndexing", () => {
    const plate = fs.readFileSync(path.join(EXAMPLES_DIR, "01-quad-plate", "plate.vtk"), "utf-8");

    assert.equal(vtkIndexing.canIndex?.("mesh.vtk", ""), true);
    assert.equal(vtkIndexing.canIndex?.("unknown.txt", plate), true);
    assert.equal(vtkIndexing.canIndex?.("part.stl", "solid box\nendsolid box\n"), false);
    assert.equal(vtkIndexing.canIndex?.("notes.txt", "plain text document"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;

    const ctx: DslIndexFileContext = {
      uri: "plate.vtk",
      text: plate,
      extension: ".vtk",
      language: "vtk",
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
      setParsedModel(m: unknown) {
        parsedModel = m;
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

    vtkIndexing.indexFile?.(ctx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("2D Quad Plate Mesh"));
    assert.ok(added.includes("POLYDATA"));
    assert.ok(added.includes("POINTS"));
    assert.ok(added.includes("POLYGONS"));
    assert.ok(added.includes("temperature"));
  });
});
