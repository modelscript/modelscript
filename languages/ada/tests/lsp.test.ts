// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { adaIndexing } from "../src/indexing.js";
import { getAdaCompletions, getAdaDocumentSymbols, getAdaHover, validateAda } from "../src/lsp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/ada — LSP Services & Workspace Indexing", () => {
  it("validates Ada files and extracts hierarchical document symbols", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-imu-filter", "imu_filter.adb"), "utf8");
    const diags = validateAda(src, "imu_filter.adb");
    assert.strictEqual(diags.length, 0);

    const symbols = getAdaDocumentSymbols(src, "imu_filter.adb");
    assert.strictEqual(symbols.length, 1);
    const pkgSym = symbols[0];
    assert.ok(pkgSym);
    assert.strictEqual(pkgSym.name, "IMU_Filter");
    assert.ok(pkgSym.children?.some((c) => c.name === "Alpha"));
    assert.ok(pkgSym.children?.some((c) => c.name === "Pitch"));
    assert.ok(pkgSym.children?.some((c) => c.name === "Update"));
  });

  it("provides hover documentation and prefix completions", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-imu-filter", "imu_filter.adb"), "utf8");
    // Line 2 (0-based): "  Alpha : constant Float := 0.98;"
    const hoverAlpha = getAdaHover(src, { line: 2, character: 4 }, "imu_filter.adb");
    assert.ok(hoverAlpha !== null);
    assert.ok(hoverAlpha.contents.value.includes("Alpha"));
    assert.ok(hoverAlpha.contents.value.includes("0.98"));

    const completions = getAdaCompletions(src, { line: 7, character: 2 }, "imu_filter.adb");
    assert.ok(completions.some((c) => c.label === "Alpha"));
    assert.ok(completions.some((c) => c.label === "package"));
    assert.ok(completions.some((c) => c.label === "Float"));

    const prefixCompletions = getAdaCompletions(src, { line: 7, character: 6 }, "imu_filter.adb");
    assert.ok(prefixCompletions.some((c) => c.label === "Pitch"));
    assert.ok(!prefixCompletions.some((c) => c.label === "Alpha"));
  });

  it("sniffs Ada content accurately and rejects unrelated languages in canIndex", () => {
    const imuSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-imu-filter", "imu_filter.adb"), "utf8");
    const ctrlSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-flight-control", "flight_ctrl.ads"), "utf8");

    assert.strictEqual(adaIndexing.canIndex?.("imu_filter.adb", ""), true);
    assert.strictEqual(adaIndexing.canIndex?.("flight_ctrl.ads", ""), true);
    assert.strictEqual(adaIndexing.canIndex?.("avionics.ada", ""), true);
    assert.strictEqual(adaIndexing.canIndex?.("untitled.txt", imuSrc), true);
    assert.strictEqual(adaIndexing.canIndex?.("untitled.txt", ctrlSrc), true);

    assert.strictEqual(adaIndexing.canIndex?.("model.mo", "package Pendulum\n  Real x;\nend Pendulum;"), false);
    assert.strictEqual(adaIndexing.canIndex?.("main.c", "int main(void) { return 0; }"), false);
  });
});
