// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { BlifErrorCode } from "../src/errors.js";
import { lintBlif } from "../src/lints/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/blif — Semantic Linter", () => {
  it("produces zero diagnostics on valid BLIF examples", () => {
    const adderSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-full-adder", "full_adder.blif"), "utf8");
    const toggleSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-toggle-latch", "toggle.blif"), "utf8");

    assert.deepStrictEqual(lintBlif(adderSrc), []);
    assert.deepStrictEqual(lintBlif(toggleSrc), []);
  });

  it("detects missing .end (BLIF1002) and duplicate/undefined signals (BLIF2001, BLIF2002)", () => {
    const bad = `
      .model broken_netlist
      .inputs a a
      .outputs y
      .names a missing_sig y
      11 1
    `;
    const diags = lintBlif(bad);
    assert.ok(diags.some((d) => d.id === BlifErrorCode.MISSING_END.id));
    assert.ok(diags.some((d) => d.id === BlifErrorCode.DUPLICATE_SIGNAL.id));
    assert.ok(diags.some((d) => d.id === BlifErrorCode.UNDEFINED_SIGNAL.id));
  });

  it("detects PLA cube width mismatch (BLIF3001), invalid cube chars (BLIF3002), and invalid latch spec (BLIF3003)", () => {
    const bad = `
      .model bad_gates
      .inputs a b clk
      .outputs y q
      .names a b y
      101 1
      1x 1
      .latch y q xx clk 9
      .end
    `;
    const diags = lintBlif(bad);
    assert.ok(diags.some((d) => d.id === BlifErrorCode.CUBE_WIDTH_MISMATCH.id));
    assert.ok(diags.some((d) => d.id === BlifErrorCode.INVALID_CUBE_CHAR.id));
    const latchErrors = diags.filter((d) => d.id === BlifErrorCode.INVALID_LATCH_SPEC.id);
    assert.strictEqual(latchErrors.length, 2);
  });
});
