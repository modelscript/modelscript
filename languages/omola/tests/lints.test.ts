// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintOmola, OmolaErrorCode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/omola — Static Analysis & Lints (OML1001–OML4002)", () => {
  it("reports zero errors or warnings on valid OMOLA examples", () => {
    const tank = fs.readFileSync(path.join(EXAMPLES_DIR, "01-thermal-tank", "tank.om"), "utf-8");
    const motor = fs.readFileSync(path.join(EXAMPLES_DIR, "02-dc-motor", "motor.omola"), "utf-8");

    assert.equal(lintOmola(tank).length, 0);
    assert.equal(lintOmola(motor).length, 0);
  });

  it("detects syntax errors, unclosed classes, and mismatched END names", () => {
    const unclosed = `
Foo ISA Model;
  PARAMETER k = 1.0;
  VARIABLE x;
  EQUATION
    x' = -k * x;
`;
    const diagsUnclosed = lintOmola(unclosed);
    assert.ok(diagsUnclosed.some((d) => d.id === OmolaErrorCode.UNCLOSED_CLASS.id));

    const mismatched = `
Foo ISA Model;
  VARIABLE x;
  EQUATION
    x' = -x;
END Bar;
`;
    const diagsMismatched = lintOmola(mismatched);
    assert.ok(diagsMismatched.some((d) => d.id === OmolaErrorCode.MISMATCHED_END_NAME.id));

    const syntaxErr = `
BadSyntax ISA Model;
  PARAMETER k = ;
END BadSyntax;
`;
    const diagsSyntax = lintOmola(syntaxErr);
    assert.ok(diagsSyntax.some((d) => d.id === OmolaErrorCode.SYNTAX_ERROR.id));
  });

  it("detects duplicate declarations, undefined symbols, differentiated parameters, and unused warnings", () => {
    const invalid = `
BrokenModel ISA Model;
  PARAMETER k = 2.0, unusedParam = 5.0;
  VARIABLE k, x;
  EQUATION
    k' = -ghost * x;
    x' = -k * x;
END BrokenModel;
`;
    const diags = lintOmola(invalid);
    assert.ok(
      diags.some((d) => d.id === OmolaErrorCode.DUPLICATE_SYMBOL.id),
      "Expected OML2001 duplicate symbol",
    );
    assert.ok(
      diags.some((d) => d.id === OmolaErrorCode.UNDEFINED_SYMBOL.id),
      "Expected OML2002 undefined symbol",
    );
    assert.ok(
      diags.some((d) => d.id === OmolaErrorCode.DIFFERENTIAL_PARAMETER.id),
      "Expected OML3002 differential parameter",
    );
    assert.ok(
      diags.some((d) => d.id === OmolaErrorCode.UNUSED_SYMBOL.id),
      "Expected OML4001 unused symbol warning",
    );
  });
});
