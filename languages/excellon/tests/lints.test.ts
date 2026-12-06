// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { ExcellonErrorCode } from "../src/errors.js";
import { lintExcellon } from "../src/lints/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/excellon — Static & DFM Linter", () => {
  it("reports zero diagnostics for both valid reference examples", () => {
    const viasSource = fs.readFileSync(path.join(EXAMPLES_DIR, "01-pcb-vias", "vias.drl"), "utf-8");
    const mountSource = fs.readFileSync(path.join(EXAMPLES_DIR, "02-metric-slots", "mount.xln"), "utf-8");

    assert.equal(lintExcellon(viasSource).length, 0);
    assert.equal(lintExcellon(mountSource).length, 0);
  });

  it("detects syntax, duplicate tool, undefined tool, and drill-before-tool errors", () => {
    const bad = [
      "M48",
      "INCH,TZ",
      "T01C0.015",
      "T01C0.020",
      "T02C0",
      "%",
      "X01000Y01000",
      "T99",
      "X02000Y02000",
      "UNKNOWN_OPCODE",
    ].join("\n");

    const diags = lintExcellon(bad);
    const ids = new Set(diags.map((d) => d.id));

    assert.ok(ids.has(ExcellonErrorCode.SYNTAX_ERROR.id));
    assert.ok(ids.has(ExcellonErrorCode.DUPLICATE_TOOL.id));
    assert.ok(ids.has(ExcellonErrorCode.INVALID_TOOL_DIAMETER.id));
    assert.ok(ids.has(ExcellonErrorCode.DRILL_BEFORE_TOOL_SELECT.id));
    assert.ok(ids.has(ExcellonErrorCode.UNDEFINED_TOOL.id));
    assert.ok(ids.has(ExcellonErrorCode.MISSING_PROGRAM_END.id));
    assert.ok(ids.has(ExcellonErrorCode.UNUSED_TOOL.id));
  });

  it("detects missing header terminator (%) and missing unit directive", () => {
    const noHeaderEnd = "M48\nT01C0.500\nT01\nX01000Y01000\nM30\n";
    const diags = lintExcellon(noHeaderEnd);
    const ids = new Set(diags.map((d) => d.id));

    assert.ok(ids.has(ExcellonErrorCode.MISSING_HEADER_END.id));
    assert.ok(ids.has(ExcellonErrorCode.MISSING_UNIT_SPEC.id));
  });
});
