// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Gasp4ErrorCode } from "../src/errors.js";
import { lintGasp4 } from "../src/lints/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/gasp4 — Static Linter", () => {
  it("produces zero error diagnostics for both canonical examples", () => {
    const ex1 = fs.readFileSync(path.join(EXAMPLES_DIR, "01-soaking-pit", "soaking_pit.gasp"), "utf8");
    const ex2 = fs.readFileSync(path.join(EXAMPLES_DIR, "02-tanker-fleet", "tanker.g4"), "utf8");

    const diags1 = lintGasp4(ex1);
    const diags2 = lintGasp4(ex2);

    assert.equal(
      diags1.filter((d) => d.severity === "error").length,
      0,
      `Unexpected errors in example 1: ${diags1.map((d) => d.message).join("; ")}`,
    );
    assert.equal(
      diags2.filter((d) => d.severity === "error").length,
      0,
      `Unexpected errors in example 2: ${diags2.map((d) => d.message).join("; ")}`,
    );
  });

  it("reports duplicate PARAM, undefined symbol, invalid state index, unclosed SUBROUTINE, and missing FIN", () => {
    const invalidDeck = `
C INVALID TEST DECK
      SUBROUTINE EVNTS
      PARAM A = 1.0, A = 2.0
      SS(0) = UNDEF_VAR + 1.0
      DD(1) = A * 2.0
`;
    const diags = lintGasp4(invalidDeck);
    const codes = new Set(diags.map((d) => d.id));

    assert.ok(codes.has(Gasp4ErrorCode.DUPLICATE_PARAMETER.id), "Expected GASP42001 duplicate parameter");
    assert.ok(codes.has(Gasp4ErrorCode.UNDEFINED_SYMBOL.id), "Expected GASP42002 undefined symbol");
    assert.ok(codes.has(Gasp4ErrorCode.INVALID_STATE_INDEX.id), "Expected GASP43001 invalid state index");
    assert.ok(codes.has(Gasp4ErrorCode.UNCLOSED_SUBROUTINE.id), "Expected GASP43002 unclosed subroutine");
    assert.ok(codes.has(Gasp4ErrorCode.MISSING_FIN.id), "Expected GASP44001 missing FIN warning");
    assert.ok(codes.has(Gasp4ErrorCode.MISSING_STATE_SUBROUTINE.id), "Expected GASP44002 missing STATE warning");
  });
});
