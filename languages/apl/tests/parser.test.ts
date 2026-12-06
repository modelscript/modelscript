// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { parseApl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/apl — Parser", () => {
  it("parses 01-mean-variance/stats.apl with vector strand, reductions, and comments", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "01-mean-variance/stats.apl"), "utf-8");
    const prog = parseApl(src, "stats.apl");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.title, "APL Vector Statistics");
    assert.equal(prog.comments.length, 1);
    assert.ok(prog.variables.has("X"));
    assert.ok(prog.variables.has("N"));
    assert.ok(prog.variables.has("MEAN"));
    assert.ok(prog.variables.has("VAR"));
    assert.ok(prog.variables.has("STD"));

    const xInfo = prog.variables.get("X");
    assert.ok(xInfo);
    assert.equal(xInfo.isVector, true);
    assert.equal(xInfo.vectorLength, 5);
    assert.deepEqual(xInfo.vectorValues, [2.5, 4.0, 3.5, 6.0, 4.0]);

    const varInfo = prog.variables.get("VAR");
    assert.ok(varInfo);
    assert.equal(varInfo.expr.kind, "dyadic");
    if (varInfo.expr.kind === "dyadic") {
      assert.equal(varInfo.expr.op, "÷");
    }
  });

  it("parses 02-euler-decay/decay.aplf traditional del-function", () => {
    const src = fs.readFileSync(path.join(EXAMPLES_DIR, "02-euler-decay/decay.aplf"), "utf-8");
    const prog = parseApl(src, "decay.aplf");

    assert.equal(prog.parseDiagnostics.length, 0);
    assert.equal(prog.tradfns.size, 1);

    const decay = prog.tradfns.get("DECAY");
    assert.ok(decay);
    assert.equal(decay.closed, true);
    assert.equal(decay.resultVar, "R");
    assert.equal(decay.leftArg, "LAMBDA");
    assert.equal(decay.rightArg, "N0");
    assert.equal(decay.body.length, 2);
  });

  it("parses dfns, high-minus literals, diamond separators, and reports unclosed tradfns", () => {
    const src = "NORM ← { (+/⍵ ⋆ 2) ⋆ 0.5 } ⋄ NEG ← ¯3.5\n∇ Z ← BROKEN X\n  Z ← X + 1\n";
    const prog = parseApl(src, "dfn.apl");

    assert.equal(prog.dfns.size, 1);
    const norm = prog.dfns.get("NORM");
    assert.ok(norm);
    assert.equal(norm.usesOmega, true);
    assert.equal(norm.usesAlpha, false);

    const neg = prog.variables.get("NEG");
    assert.ok(neg);
    assert.equal(neg.numericValue, -3.5);

    assert.ok(prog.parseDiagnostics.some((d) => d.code === "APL1002"));
  });
});
