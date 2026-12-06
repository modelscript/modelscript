// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SapErrorCode } from "../src/errors.js";
import { lintSap } from "../src/lints/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/sap — Structural Domain Linter", () => {
  it("reports zero diagnostics on valid SAP2000 examples", () => {
    const beam = fs.readFileSync(path.join(EXAMPLES_DIR, "01-cantilever-beam", "cantilever.s2k"), "utf8");
    const frame = fs.readFileSync(path.join(EXAMPLES_DIR, "02-two-story-frame", "frame.sap"), "utf8");

    assert.strictEqual(lintSap(beam).length, 0);
    assert.strictEqual(lintSap(frame).length, 0);
  });

  it("detects duplicate joints, undefined joints, invalid E1/U12, degenerate frames, and missing END TABLE DATA", () => {
    const badSrc = `
TABLE:  "JOINT COORDINATES"
   Joint=1   XorR=0   Y=0   Z=0
   Joint=1   XorR=2   Y=0   Z=0

TABLE:  "CONNECTIVITY - FRAME"
   Frame=1   JointI=1   JointJ=1
   Frame=2   JointI=1   JointJ=99

TABLE:  "MATERIAL PROPERTIES 02 - BASIC MECHANICAL PROPERTIES"
   Material=BADMAT   E1=-100   U12=0.6
`;
    const diags = lintSap(badSrc);
    const ids = new Set(diags.map((d) => d.id));

    assert.ok(ids.has(SapErrorCode.DUPLICATE_JOINT.id), "Expected SAP2001 duplicate-joint");
    assert.ok(ids.has(SapErrorCode.DEGENERATE_FRAME_ELEMENT.id), "Expected SAP3003 degenerate-frame-element");
    assert.ok(ids.has(SapErrorCode.UNDEFINED_JOINT.id), "Expected SAP2002 undefined-joint");
    assert.ok(ids.has(SapErrorCode.INVALID_ELASTIC_MODULUS.id), "Expected SAP3001 invalid-elastic-modulus");
    assert.ok(ids.has(SapErrorCode.INVALID_POISSON_RATIO.id), "Expected SAP3002 invalid-poisson-ratio");
    assert.ok(ids.has(SapErrorCode.MISSING_END_TABLE_DATA.id), "Expected SAP4001 missing-end-table-data");
  });
});
