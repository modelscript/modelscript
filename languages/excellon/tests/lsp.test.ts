// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  excellonIndexing,
  getExcellonCompletions,
  getExcellonDocumentSymbols,
  getExcellonHover,
  validateExcellon,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

const VIAS_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "01-pcb-vias", "vias.drl"), "utf-8");
const MOUNT_SOURCE = fs.readFileSync(path.join(EXAMPLES_DIR, "02-metric-slots", "mount.xln"), "utf-8");

type IndexContext = Parameters<NonNullable<typeof excellonIndexing.indexFile>>[0];

describe("@modelscript/excellon — LSP Services & UnifiedWorkspace Indexing", () => {
  it("validates Excellon files via validateExcellon", () => {
    assert.equal(validateExcellon(VIAS_SOURCE, "vias.drl").length, 0);
    assert.equal(validateExcellon(MOUNT_SOURCE, "mount.xln").length, 0);

    const diags = validateExcellon("M48\nINCH,TZ\n%\nT99\nX01000Y01000\n", "bad.drl");
    assert.ok(diags.some((d) => d.code === "EXC2002" && d.severity === 1));
    assert.ok(diags.some((d) => d.code === "EXC4001" && d.severity === 2));
    assert.ok(diags.every((d) => d.source === "modelscript-excellon"));
  });

  it("extracts hierarchical document symbols via getExcellonDocumentSymbols", () => {
    const syms = getExcellonDocumentSymbols(MOUNT_SOURCE, "mount.xln");
    assert.equal(syms.length, 1);
    const root = syms[0];
    assert.ok(root);
    assert.equal(root.name, "mount");
    const names = (root.children ?? []).map((c) => c.name);
    assert.ok(names.includes("T01"));
    assert.ok(names.includes("T02"));
    assert.ok(names.includes("Slot #1"));
  });

  it("provides markdown hover documentation via getExcellonHover", () => {
    // Line 1 of vias.drl: "M48"
    const m48Hover = getExcellonHover(VIAS_SOURCE, { line: 1, character: 1 }, "vias.drl");
    assert.ok(m48Hover);
    assert.ok(m48Hover.contents.value.includes("M48"));

    // Line 9 of vias.drl: "T01"
    const t01Hover = getExcellonHover(VIAS_SOURCE, { line: 9, character: 1 }, "vias.drl");
    assert.ok(t01Hover);
    assert.ok(t01Hover.contents.value.includes("Tool T01"));
    assert.ok(t01Hover.contents.value.includes("0.015"));

    // Line 8 of mount.xln: "X05000Y05000G85X05000Y08000" -> G85 at char 13
    const g85Hover = getExcellonHover(MOUNT_SOURCE, { line: 8, character: 13 }, "mount.xln");
    assert.ok(g85Hover);
    assert.ok(g85Hover.contents.value.includes("G85"));
  });

  it("provides directive and tool completions via getExcellonCompletions", () => {
    const allItems = getExcellonCompletions(VIAS_SOURCE.trimEnd() + "\n", { line: 15, character: 0 }, "vias.drl");
    const labels = new Set(allItems.map((i) => i.label));
    assert.ok(labels.has("M48"));
    assert.ok(labels.has("INCH"));
    assert.ok(labels.has("G85"));
    assert.ok(labels.has("T01"));
    assert.ok(labels.has("T02"));

    const filtered = getExcellonCompletions(VIAS_SOURCE.trimEnd() + "\nT0", { line: 15, character: 2 }, "vias.drl");
    assert.ok(filtered.some((i) => i.label === "T01"));
    assert.ok(!filtered.some((i) => i.label === "M48"));
  });

  it("supports UnifiedWorkspace indexing and negative collision checks via excellonIndexing", () => {
    assert.equal(excellonIndexing.canIndex("vias.drl", ""), true);
    assert.equal(excellonIndexing.canIndex("mount.xln", ""), true);
    assert.equal(excellonIndexing.canIndex("drill.exc", ""), true);
    assert.equal(excellonIndexing.canIndex("snippet.txt", VIAS_SOURCE), true);
    assert.equal(excellonIndexing.canIndex("snippet.txt", MOUNT_SOURCE), true);
    assert.equal(excellonIndexing.canIndex("snippet.txt", "M48\nT01C0.035\n%\nM30"), true);

    // Negative collision checks
    assert.equal(excellonIndexing.canIndex("notes.txt", "hello world"), false);
    assert.equal(excellonIndexing.canIndex("board.gbr", "%FSLAX24Y24*%\n%MOMM*%\nM02*"), false);
    assert.equal(excellonIndexing.canIndex("pendulum.mo", "model Pendulum Real x; end Pendulum;"), false);

    const added: string[] = [];
    let parsedModel: unknown = null;
    const mockCtx = {
      uri: "vias.drl",
      text: VIAS_SOURCE,
      setParsedModel(model: unknown) {
        parsedModel = model;
      },
      addSymbol(name: string) {
        added.push(name);
        return added.length;
      },
    } as unknown as IndexContext;

    excellonIndexing.indexFile?.(mockCtx);
    assert.ok(parsedModel !== null);
    assert.ok(added.includes("vias"));
    assert.ok(added.includes("T01"));
    assert.ok(added.includes("T02"));
  });
});
