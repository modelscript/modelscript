// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { sdfIndexing } from "../src/indexing.js";
import { getSdfCompletions, getSdfDocumentSymbols, getSdfHover, validateSdf } from "../src/lsp.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/sdf — LSP Services & Content Sniffing", () => {
  it("sniffs DELAYFILE strictly so .sdf never collides with molfile, smiles, or urdf", () => {
    const aluSource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-alu-timing", "alu.sdf"), "utf8");
    assert.strictEqual(sdfIndexing.canIndex("alu.sdf", aluSource), true);
    assert.strictEqual(sdfIndexing.canIndex("reg.sdf3", '(delayfile (design "r"))'), true);

    // Chemical MDL Molfile / SDF (V2000)
    const molfileSdf = "\n  Mrv2014 01012020\n\n  3  2  0  0  0  0            999 V2000\n$$$$\n";
    assert.strictEqual(sdfIndexing.canIndex("aspirin.sdf", molfileSdf), false);

    // Gazebo / URDF Simulation Description Format XML
    const gazeboSdf = `<?xml version="1.0"?><sdf version="1.7"><world name="default"></world></sdf>`;
    assert.strictEqual(sdfIndexing.canIndex("world.sdf", gazeboSdf), false);

    // SMILES
    assert.strictEqual(sdfIndexing.canIndex("ethanol.sdf", "CCO ethanol\n"), false);
  });

  it("provides diagnostics, document symbols, hover, and completions", () => {
    const dffSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-dff-setup-hold", "dff.sdf3"), "utf8");

    const diags = validateSdf(dffSource, "dff.sdf3");
    assert.strictEqual(diags.length, 0);

    const symbols = getSdfDocumentSymbols(dffSource, "dff.sdf3");
    assert.strictEqual(symbols.length, 1);
    assert.strictEqual(symbols[0]!.name, "regfile");
    assert.strictEqual(symbols[0]!.children?.length, 1);
    assert.strictEqual(symbols[0]!.children![0]!.name, "u_reg0");
    assert.strictEqual(symbols[0]!.children![0]!.children?.length, 3);

    const hoverKw = getSdfHover(dffSource, { line: 9, character: 10 }, "dff.sdf3");
    assert.ok(hoverKw?.contents.value.includes("IOPATH"));

    const hoverCell = getSdfHover(dffSource, { line: 5, character: 15 }, "dff.sdf3");
    assert.ok(hoverCell?.contents.value.includes("DFFPOSX1"));

    const completions = getSdfCompletions(dffSource, { line: 0, character: 0 }, "dff.sdf3");
    assert.ok(completions.some((c) => c.label === "DELAYFILE"));
    assert.ok(completions.some((c) => c.label === "IOPATH"));
    assert.ok(completions.some((c) => c.label === "TIMINGCHECK"));
    assert.ok(completions.some((c) => c.label === "u_reg0"));
  });
});
