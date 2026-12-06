// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { SdfErrorCode } from "../src/errors.js";
import { lintSdf } from "../src/lints/index.js";

describe("@modelscript/sdf — Lints", () => {
  it("produces zero diagnostics on a valid IEEE 1497 SDF file", () => {
    const valid = `
      (DELAYFILE
        (SDFVERSION "3.0")
        (DESIGN "alu_core")
        (TIMESCALE 1ns)
        (CELL
          (CELLTYPE "NAND2X1")
          (INSTANCE u_nand0)
          (DELAY
            (ABSOLUTE
              (IOPATH A Y (0.12:0.15:0.19))
            )
          )
        )
      )
    `;
    const diags = lintSdf(valid);
    assert.strictEqual(diags.length, 0);
  });

  it("reports syntax/unclosed errors (SDF1001/SDF1002), duplicate instances (SDF2001), inverted triples (SDF3001), and negative delays (SDF3003)", () => {
    const invalidTriplesAndDup = `
      (DELAYFILE
        (SDFVERSION "3.0")
        (DESIGN "bad_design")
        (TIMESCALE 1ns)
        (CELL
          (CELLTYPE "INVX1")
          (INSTANCE u_inv0)
          (DELAY
            (ABSOLUTE
              (IOPATH A Y (0.30:0.15:0.10))
            )
          )
        )
        (CELL
          (CELLTYPE "INVX1")
          (INSTANCE u_inv0)
          (DELAY
            (ABSOLUTE
              (IOPATH A Y (-0.05:0.10:0.20))
            )
          )
        )
      )
    `;
    const diags = lintSdf(invalidTriplesAndDup);
    assert.ok(diags.some((d) => d.code === SdfErrorCode.INVALID_DELAY_TRIPLE.id));
    assert.ok(diags.some((d) => d.code === SdfErrorCode.DUPLICATE_INSTANCE.id));
    assert.ok(diags.some((d) => d.code === SdfErrorCode.NEGATIVE_DELAY.id));

    const unclosed = `(DELAYFILE (DESIGN "unclosed")`;
    const unclosedDiags = lintSdf(unclosed);
    assert.ok(unclosedDiags.some((d) => d.code === SdfErrorCode.UNCLOSED_EXPR.id));

    const notSdf = `hello world`;
    const syntaxDiags = lintSdf(notSdf);
    assert.ok(syntaxDiags.some((d) => d.code === SdfErrorCode.SYNTAX_ERROR.id));
  });
});
