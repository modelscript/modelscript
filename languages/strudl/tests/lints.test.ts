// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintStrudl, StrudlErrorCode } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/strudl — Static Linter", () => {
  it("produces zero diagnostics on valid portal frame and warren truss examples", () => {
    const portal = fs.readFileSync(path.join(EXAMPLES_DIR, "01-portal-frame", "portal.strudl"), "utf-8");
    const truss = fs.readFileSync(path.join(EXAMPLES_DIR, "02-warren-truss", "truss.gti"), "utf-8");

    assert.deepEqual(lintStrudl(portal), []);
    assert.deepEqual(lintStrudl(truss), []);
  });

  it("reports duplicate joints, undefined joints, degenerate members, and non-positive E", () => {
    const badDeck = [
      "STRUDL 'BAD' 'INVALID FRAME'",
      "TYPE PLANE FRAME",
      "JOINT COORDINATES",
      "  1 0.0 0.0",
      "  1 5.0 0.0",
      "  2 0.0 0.0",
      "MEMBER INCIDENCES",
      "  1 1 2",
      "  2 1 99",
      "  3 2 2",
      "CONSTANTS",
      "  E -29000.0 ALL",
    ].join("\n");

    const diags = lintStrudl(badDeck);
    const ids = new Set(diags.map((d) => d.id));

    assert.ok(ids.has(StrudlErrorCode.DUPLICATE_JOINT.id), "Expected STR2001 duplicate joint");
    assert.ok(ids.has(StrudlErrorCode.UNDEFINED_JOINT.id), "Expected STR2003 undefined joint");
    assert.ok(ids.has(StrudlErrorCode.INVALID_MATERIAL_CONSTANT.id), "Expected STR3001 invalid E");
    assert.ok(ids.has(StrudlErrorCode.DEGENERATE_MEMBER.id), "Expected STR3002 degenerate member");
    assert.ok(ids.has(StrudlErrorCode.NO_SUPPORTS.id), "Expected STR3003 no supports");
    assert.ok(ids.has(StrudlErrorCode.MISSING_ANALYSIS.id), "Expected STR4002 missing analysis");
    assert.ok(ids.has(StrudlErrorCode.MISSING_FINISH.id), "Expected STR4001 missing finish");
  });

  it("reports syntax errors (STR1001) and duplicate/undefined members (STR2002, STR2004)", () => {
    const badSyntaxDeck = [
      "STRUDL 'SYN' 'SYNTAX CHECK'",
      "JOINT COORDINATES",
      "  1 ABC 0.0 SUPPORT",
      "  2 10.0 0.0 SUPPORT",
      "MEMBER INCIDENCES",
      "  1 1 2",
      "  1 1 2",
      "MEMBER PROPERTIES",
      "  99 PRISMATIC AX 10.0",
      "STIFFNESS ANALYSIS",
      "FINISH",
    ].join("\n");

    const diags = lintStrudl(badSyntaxDeck);
    const ids = new Set(diags.map((d) => d.id));
    assert.ok(ids.has(StrudlErrorCode.SYNTAX_ERROR.id), "Expected STR1001 syntax error");
    assert.ok(ids.has(StrudlErrorCode.DUPLICATE_MEMBER.id), "Expected STR2002 duplicate member");
    assert.ok(ids.has(StrudlErrorCode.UNDEFINED_MEMBER.id), "Expected STR2004 undefined member");
  });
});
