// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintApl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/apl — Static Lints (APL1001–APL4001)", () => {
  it("produces zero errors on valid example programs", () => {
    const statsSrc = fs.readFileSync(path.join(EXAMPLES_DIR, "01-mean-variance/stats.apl"), "utf-8");
    const decaySrc = fs.readFileSync(path.join(EXAMPLES_DIR, "02-euler-decay/decay.aplf"), "utf-8");

    const statsErrors = lintApl(statsSrc).filter((d) => d.severity === "error");
    assert.equal(
      statsErrors.length,
      0,
      `Unexpected errors in stats.apl: ${statsErrors.map((e) => e.message).join("; ")}`,
    );

    const decayDiags = lintApl(decaySrc);
    assert.equal(
      decayDiags.length,
      0,
      `Unexpected diagnostics in decay.aplf: ${decayDiags.map((e) => e.message).join("; ")}`,
    );
  });

  it("emits APL1001, APL1002, APL2001, APL2002, APL3001, APL3002, and APL4001 for invalid inputs", () => {
    const broken = [
      "UNTERM ← 'abc",
      "A ← UNKNOWN_VAR + 1",
      "BAD_DIV ← 5 ÷ 0",
      "EMPTY_DFN ← {}",
      "MISMATCH ← 1 2 + 3 4 5",
      "UNUSED ← 42",
      "∇ R ← F X",
      "  R ← X + 1",
      "∇",
      "∇ R ← F X",
      "  R ← X × 2",
      "∇",
      "∇ R ← UNCLOSED X",
      "  R ← X",
    ].join("\n");

    const diags = lintApl(broken);
    const codes = new Set(diags.map((d) => d.id));

    assert.ok(codes.has("APL1001"), "Expected APL1001 syntax error");
    assert.ok(codes.has("APL1002"), "Expected APL1002 unclosed tradfn");
    assert.ok(codes.has("APL2001"), "Expected APL2001 undefined symbol");
    assert.ok(codes.has("APL2002"), "Expected APL2002 duplicate tradfn");
    assert.ok(codes.has("APL3001"), "Expected APL3001 domain/structural error");
    assert.ok(codes.has("APL3002"), "Expected APL3002 vector length mismatch");
    assert.ok(codes.has("APL4001"), "Expected APL4001 unused variable warning");
  });
});
