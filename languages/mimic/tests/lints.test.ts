// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintMimic, MimicErrorCode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/mimic — Static Semantic Lints (MIMIC1001–MIMIC4002)", () => {
  it("reports zero errors and zero warnings on both valid example decks", () => {
    const vanderpol = fs.readFileSync(path.join(EXAMPLES_DIR, "01-van-der-pol", "vanderpol.mim"), "utf8");
    const spring = fs.readFileSync(path.join(EXAMPLES_DIR, "02-damped-spring", "spring.mimic"), "utf8");

    const vDiags = lintMimic(vanderpol);
    assert.equal(
      vDiags.length,
      0,
      `Expected 0 diagnostics for vanderpol.mim, got: ${vDiags.map((d) => d.message).join("; ")}`,
    );

    const sDiags = lintMimic(spring);
    assert.equal(
      sDiags.length,
      0,
      `Expected 0 diagnostics for spring.mimic, got: ${sDiags.map((d) => d.message).join("; ")}`,
    );
  });

  it("detects duplicate symbols (MIMIC2001) and undefined references (MIMIC2002)", () => {
    const src = `
* DUPLICATE AND UNDEFINED
  CON(K, 1.0)
  PAR(K, 2.0)
  Y = INT(MISSING_DERIV, 0.0)
  FIN(T, 5.0)
  END
`;
    const diags = lintMimic(src);
    assert.ok(diags.some((d) => d.code === MimicErrorCode.DUPLICATE_SYMBOL.id));
    assert.ok(diags.some((d) => d.code === MimicErrorCode.UNDEFINED_SYMBOL.id));
  });

  it("detects invalid block arity (MIMIC3001), invalid FIN limit (MIMIC3002), and missing END (MIMIC4001)", () => {
    const src = `
  PAR(X0, 0.0)
  Y = INT(X0)
  FIN(T, -1.0)
`;
    const diags = lintMimic(src);
    assert.ok(diags.some((d) => d.code === MimicErrorCode.INVALID_BLOCK_ARITY.id));
    assert.ok(diags.some((d) => d.code === MimicErrorCode.INVALID_FIN_LIMIT.id));
    assert.ok(diags.some((d) => d.code === MimicErrorCode.MISSING_END.id));
  });
});
