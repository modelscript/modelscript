// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintIdl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/idl — Static Lints (IDL1001–IDL4002)", () => {
  it("produces zero diagnostics on valid example programs", () => {
    const planckSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-blackbody-planck/planck.pro"), "utf-8");
    const ndviSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-ndvi-grid/ndvi.idl"), "utf-8");

    const planckDiags = lintIdl(planckSrc);
    assert.equal(
      planckDiags.length,
      0,
      `Unexpected diagnostics in planck.pro: ${planckDiags.map((d) => d.message).join("; ")}`,
    );

    const ndviDiags = lintIdl(ndviSrc);
    assert.equal(
      ndviDiags.length,
      0,
      `Unexpected diagnostics in ndvi.idl: ${ndviDiags.map((d) => d.message).join("; ")}`,
    );
  });

  it("emits IDL1001, IDL1002, IDL2001, IDL2002, IDL3001, IDL3002, and IDL4001 for invalid routines", () => {
    const broken = [
      "PRO dup_proc, x",
      "  bad_str = 'unterminated",
      "  bad_ref = missing_var + x",
      "  bad_arr = FLTARR(0)",
      "  bad_div = x / 0",
      "  unused_local = 42",
      "  RETURN, x",
      "END",
      "PRO dup_proc, y",
      "  z = y + 1",
      "END",
      "PRO unclosed_tail, a",
      "  b = a + 1",
    ].join("\n");

    const diags = lintIdl(broken);
    const codes = new Set(diags.map((d) => d.id));

    assert.ok(codes.has("IDL1001"), "Expected IDL1001 syntax error");
    assert.ok(codes.has("IDL1002"), "Expected IDL1002 unclosed block");
    assert.ok(codes.has("IDL2001"), "Expected IDL2001 duplicate routine");
    assert.ok(codes.has("IDL2002"), "Expected IDL2002 undefined variable");
    assert.ok(codes.has("IDL3001"), "Expected IDL3001 invalid array allocation");
    assert.ok(codes.has("IDL3002"), "Expected IDL3002 domain/structural error");
    assert.ok(codes.has("IDL4001"), "Expected IDL4001 unused variable warning");
  });

  it("emits IDL4002 warning for top-level script missing END", () => {
    const diags = lintIdl("x = FINDGEN(10)\nPRINT, x\n");
    assert.ok(diags.some((d) => d.id === "IDL4002"));
    assert.equal(diags.filter((d) => d.severity === "error").length, 0);
  });
});
