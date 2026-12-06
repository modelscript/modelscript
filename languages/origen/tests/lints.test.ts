// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintOrigen, OrigenErrorCode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/origen — Static Semantic Lints (ORI1001–ORI4002)", () => {
  it("reports zero errors and zero warnings on both valid example decks", () => {
    const u235 = fs.readFileSync(path.join(EXAMPLES_DIR, "01-u235-burnup", "u235.ori"), "utf8");
    const co60 = fs.readFileSync(path.join(EXAMPLES_DIR, "02-co60-decay", "co60.o2"), "utf8");

    const uDiags = lintOrigen(u235);
    assert.equal(
      uDiags.length,
      0,
      `Expected 0 diagnostics for u235.ori, got: ${uDiags.map((d) => d.message).join("; ")}`,
    );

    const cDiags = lintOrigen(co60);
    assert.equal(
      cDiags.length,
      0,
      `Expected 0 diagnostics for co60.o2, got: ${cDiags.map((d) => d.message).join("; ")}`,
    );
  });

  it("detects duplicate nuclide ZAI (ORI2001), invalid ZAI (ORI3001), and negative mass (ORI3002)", () => {
    const src = `
TIT  Invalid Nuclides
922350 100.0
922350 -5.0
9990010 10.0
OUT  1 1 0 0
END
`;
    const diags = lintOrigen(src);
    assert.ok(diags.some((d) => d.code === OrigenErrorCode.DUPLICATE_NUCLIDE.id));
    assert.ok(diags.some((d) => d.code === OrigenErrorCode.NEGATIVE_CONCENTRATION.id));
    assert.ok(diags.some((d) => d.code === OrigenErrorCode.INVALID_ZAI.id));
  });

  it("detects missing nuclides (ORI2002), invalid step duration (ORI3003), and missing END/OUT (ORI4001/ORI4002)", () => {
    const src = `
TIT  Missing Controls
IRP  -10.0 37.5 1 2 4 2
DEC  0.0 2 3 4 2
`;
    const diags = lintOrigen(src);
    assert.ok(diags.some((d) => d.code === OrigenErrorCode.MISSING_INPUT_NUCLIDES.id));
    assert.ok(diags.some((d) => d.code === OrigenErrorCode.INVALID_STEP_TIME.id));
    assert.ok(diags.some((d) => d.code === OrigenErrorCode.MISSING_END.id));
    assert.ok(diags.some((d) => d.code === OrigenErrorCode.MISSING_OUT.id));
  });
});
