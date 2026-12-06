// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ForthErrorCode, lintForth } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/forth — Static Linter", () => {
  it("reports zero diagnostics on both valid Forth examples", () => {
    const slew = fs.readFileSync(path.join(EXAMPLES_DIR, "01-telescope-stepper/slew.fth"), "utf-8");
    const pid = fs.readFileSync(path.join(EXAMPLES_DIR, "02-pid-loop/pid.4th"), "utf-8");

    assert.deepEqual(lintForth(slew), []);
    assert.deepEqual(lintForth(pid), []);
  });

  it("emits FTH1001, FTH1002, FTH2001, FTH2002, FTH3001, FTH3002, and FTH4001 for invalid Forth", () => {
    const badSrc = `
CONSTANT MISSING-VAL
10 CONSTANT DUP-CONST
20 CONSTANT DUP-CONST
VARIABLE UNUSED-VAR
: BAD-FLOW ( x -- ) IF 1 + ;
: BAD-REF ( -- ) UNKNOWN-WORD ;
: BAD-STACK ( -- ) DROP ;
: UNCLOSED ( -- ) 1 2 +
`;
    const diags = lintForth(badSrc);
    const codes = new Set(diags.map((d) => d.code));

    assert.ok(codes.has(ForthErrorCode.SYNTAX_ERROR.code), "Expected FTH1001");
    assert.ok(codes.has(ForthErrorCode.UNBALANCED_CONTROL_FLOW.code), "Expected FTH1002");
    assert.ok(codes.has(ForthErrorCode.DUPLICATE_SYMBOL.code), "Expected FTH2001");
    assert.ok(codes.has(ForthErrorCode.UNDEFINED_WORD.code), "Expected FTH2002");
    assert.ok(codes.has(ForthErrorCode.INVALID_CONSTANT_VALUE.code), "Expected FTH3001");
    assert.ok(codes.has(ForthErrorCode.STACK_UNDERFLOW.code), "Expected FTH3002");
    assert.ok(codes.has(ForthErrorCode.UNUSED_SYMBOL.code), "Expected FTH4001");
  });
});
