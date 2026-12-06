// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { LefDefErrorCode } from "../src/errors.js";
import { lintLefDef } from "../src/lints/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/lef-def — Semantic & Physical Linter", () => {
  it("produces zero diagnostics on valid LEF and DEF examples", () => {
    const lefSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-inv-cell", "inv.lef"), "utf8");
    const defSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-top-floorplan", "chip.def"), "utf8");

    assert.deepStrictEqual(lintLefDef(lefSrc), []);
    assert.deepStrictEqual(lintLefDef(defSrc), []);
  });

  it("detects mismatched END, duplicate symbols, undefined layer, and invalid geometry in LEF", () => {
    const badLef = `
      VERSION 5.8 ;
      LAYER metal1
        TYPE ROUTING ;
        WIDTH 0.30 ;
        PITCH 0.20 ;
      END metal2
      LAYER metal1
        TYPE ROUTING ;
        WIDTH 0.14 ;
        PITCH 0.28 ;
      END metal1
      MACRO BADCELL
        SIZE 0.0 BY 2.80 ;
        PIN A
          PORT
            LAYER metal99 ;
              RECT 0 0 0.1 0.1 ;
          END
        END A
      END BADCELL
    `;
    const diags = lintLefDef(badLef);
    assert.ok(diags.some((d) => d.id === LefDefErrorCode.MISMATCHED_END.id));
    assert.ok(diags.some((d) => d.id === LefDefErrorCode.DUPLICATE_SYMBOL.id));
    assert.ok(diags.some((d) => d.id === LefDefErrorCode.UNDEFINED_SYMBOL.id));
    assert.ok(diags.some((d) => d.id === LefDefErrorCode.INVALID_GEOMETRY.id));
    assert.ok(diags.some((d) => d.id === LefDefErrorCode.MISSING_TERMINATOR.id));
  });

  it("detects DEF count mismatch, undefined instance in NETS, and missing END DESIGN", () => {
    const badDef = `
      VERSION 5.8 ;
      DESIGN broken_chip ;
      DIEAREA ( 0 0 ) ( 0 100 ) ;
      COMPONENTS 5 ;
        - u0 INVX1 + PLACED ( 0 0 ) N ;
      END COMPONENTS
      NETS 1 ;
        - n0 ( u0 Y ) ( u_missing A ) ;
      END NETS
    `;
    const diags = lintLefDef(badDef);
    assert.ok(diags.some((d) => d.id === LefDefErrorCode.INVALID_GEOMETRY.id));
    assert.ok(diags.some((d) => d.id === LefDefErrorCode.COUNT_MISMATCH.id));
    assert.ok(diags.some((d) => d.id === LefDefErrorCode.UNDEFINED_SYMBOL.id));
    assert.ok(diags.some((d) => d.id === LefDefErrorCode.MISSING_TERMINATOR.id));
  });
});
