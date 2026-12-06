// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintAvl } from "../src/lints/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/avl — Semantic & Structural Linter", () => {
  it("reports zero errors and zero warnings on valid rectangular wing and airfoil examples", () => {
    const wingText = fs.readFileSync(path.join(EXAMPLES_DIR, "01-rectangular-wing", "wing.avl"), "utf8");
    const airfoilText = fs.readFileSync(path.join(EXAMPLES_DIR, "02-naca0012-airfoil", "naca0012.airfoil"), "utf8");

    assert.deepEqual(lintAvl(wingText), []);
    assert.deepEqual(lintAvl(airfoilText), []);
  });

  it("flags invalid reference geometry, supersonic Mach, duplicate surfaces, and non-positive chord", () => {
    const invalidAvl = `Invalid Aircraft
1.25
0 0 0.0
-12.0 1.5 8.0
0.375 0.0 0.0
SURFACE
Wing
8 1.0
SECTION
0.0 0.0 0.0 -0.5 0.0
CONTROL
flap 1.0 0.75 0.0 1.0 0.0 1.0
CONTROL
flap 1.0 0.75 0.0 1.0 0.0 1.0
SURFACE
Wing
8 1.0
SECTION
0.0 0.0 0.0 1.0 0.0
NACA
2412
SECTION
0.0 4.0 0.0 1.0 0.0
NACA
2412
`;
    const diags = lintAvl(invalidAvl);
    const ids = new Set(diags.map((d) => d.id));

    assert.ok(ids.has("AVL3003"), "Expected AVL3003 invalid Mach number");
    assert.ok(ids.has("AVL3001"), "Expected AVL3001 negative Sref");
    assert.ok(ids.has("AVL2001"), "Expected AVL2001 duplicate SURFACE");
    assert.ok(ids.has("AVL3004"), "Expected AVL3004 insufficient sections on first Wing");
    assert.ok(ids.has("AVL3002"), "Expected AVL3002 negative section chord");
    assert.ok(ids.has("AVL2002"), "Expected AVL2002 duplicate CONTROL");
    assert.ok(ids.has("AVL4003"), "Expected AVL4003 missing airfoil spec warning");
  });

  it("emits AVL1002 parse diagnostic on malformed numeric header and AVL4002 on high subsonic Mach", () => {
    const badHeader = `Bad Header
0.85
0 0 0.0
not_a_number 1.5 8.0
0.0 0.0 0.0
`;
    const diags = lintAvl(badHeader);
    const ids = new Set(diags.map((d) => d.id));
    assert.ok(ids.has("AVL4002"), "Expected AVL4002 high subsonic Mach warning");
    assert.ok(ids.has("AVL1002"), "Expected AVL1002 invalid numeric data error");
  });
});
