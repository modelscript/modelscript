// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { HpglErrorCode, lintHpgl } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/hpgl — Static Linter Rules", () => {
  it("reports zero diagnostics on valid box.hpgl and bode.plt examples", () => {
    const boxSource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-plotter-box", "box.hpgl"), "utf-8");
    const bodeSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-bode-grid", "bode.plt"), "utf-8");

    assert.deepEqual(lintHpgl(boxSource), []);
    assert.deepEqual(lintHpgl(bodeSource), []);
  });

  it("detects syntax, unknown command, odd coordinates, and domain/warning diagnostics", () => {
    const emptyDiags = lintHpgl("");
    assert.ok(emptyDiags.some((d) => d.id === HpglErrorCode.EMPTY_PROGRAM.id));

    const malformedDiags = lintHpgl("IN;SP1;PU abc,10;SP0;");
    assert.ok(malformedDiags.some((d) => d.id === HpglErrorCode.MALFORMED_ARGUMENT.id));

    const unknownDiags = lintHpgl("IN;SP1;ZZ10;SP0;");
    assert.ok(unknownDiags.some((d) => d.id === HpglErrorCode.UNKNOWN_COMMAND.id));

    const oddCoordDiags = lintHpgl("IN;SP1;PD100,200,300;SP0;");
    assert.ok(oddCoordDiags.some((d) => d.id === HpglErrorCode.ODD_COORDINATE_COUNT.id));

    const badPenDiags = lintHpgl("IN;SP-1;");
    assert.ok(badPenDiags.some((d) => d.id === HpglErrorCode.INVALID_PEN_NUMBER.id));

    const badCircleDiags = lintHpgl("IN;SP1;CI0;SP0;");
    assert.ok(badCircleDiags.some((d) => d.id === HpglErrorCode.INVALID_PARAMETER_RANGE.id));

    const badScaleDiags = lintHpgl("IN;SC10,10,0,100;");
    assert.ok(badScaleDiags.some((d) => d.id === HpglErrorCode.INVALID_SCALING_WINDOW.id));

    const warnDiags = lintHpgl("PD100,100;");
    assert.ok(warnDiags.some((d) => d.id === HpglErrorCode.MISSING_INITIALIZE.id));
    assert.ok(warnDiags.some((d) => d.id === HpglErrorCode.DRAW_WITHOUT_PEN.id));

    const unparkedDiags = lintHpgl("IN;SP2;PD100,100;");
    assert.ok(unparkedDiags.some((d) => d.id === HpglErrorCode.PEN_NOT_PARKED.id));
  });
});
