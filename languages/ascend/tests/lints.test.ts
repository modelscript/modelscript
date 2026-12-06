// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { AscendErrorCode } from "../src/errors.js";
import { lintAscend } from "../src/lints/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/ascend — Lints", () => {
  it("reports zero diagnostics on valid flash_drum and cstr examples", () => {
    const flash = fs.readFileSync(path.join(EXAMPLES_DIR, "01-flash-drum", "flash.a4c"), "utf8");
    const cstr = fs.readFileSync(path.join(EXAMPLES_DIR, "02-cstr-reactor", "cstr.a4c"), "utf8");

    assert.deepEqual(lintAscend(flash), []);
    assert.deepEqual(lintAscend(cstr), []);
  });

  it("reports ASC1002 for mismatched END identifier and ASC1003 for unclosed comments", () => {
    const badEnd = `
MODEL demo;
  x IS_A real;
  x = 1.0;
END wrong_name;
`;
    const diagsEnd = lintAscend(badEnd);
    assert.ok(diagsEnd.some((d) => d.code === AscendErrorCode.MISMATCHED_END.code));

    const badComment = `
(* unclosed comment
MODEL demo;
  x IS_A real;
  x = 1.0;
END demo;
`;
    const diagsComment = lintAscend(badComment);
    assert.ok(diagsComment.some((d) => d.code === AscendErrorCode.UNCLOSED_COMMENT.code));
  });

  it("reports ASC2001 duplicate symbol, ASC2002 undefined symbol, ASC3001 invalid FIX, and ASC4001 unused variable", () => {
    const src = `
MODEL faulty;
  x, x IS_A real;
  unused_var IS_A real;
  x = unknown_var + 1.0;
METHODS
  METHOD specify;
    FIX ghost_var;
  END specify;
END faulty;
`;
    const diags = lintAscend(src);
    assert.ok(diags.some((d) => d.code === AscendErrorCode.DUPLICATE_SYMBOL.code));
    assert.ok(diags.some((d) => d.code === AscendErrorCode.UNDEFINED_SYMBOL.code));
    assert.ok(diags.some((d) => d.code === AscendErrorCode.INVALID_DOF_OPERATION.code));
    assert.ok(diags.some((d) => d.code === AscendErrorCode.UNUSED_VARIABLE.code && d.severity === "warning"));
  });
});
