// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintPds3 } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "..", "examples");

describe("@modelscript/pds3 — Semantic Linter", () => {
  it("reports zero diagnostics on valid Viking and MOLA examples", () => {
    const viking = fs.readFileSync(path.join(EXAMPLES_DIR, "01-viking-image", "viking.lbl"), "utf-8");
    const mola = fs.readFileSync(path.join(EXAMPLES_DIR, "02-mgs-mola", "mola.odl"), "utf-8");

    assert.equal(lintPds3(viking).length, 0);
    assert.equal(lintPds3(mola).length, 0);
  });

  it("detects unclosed OBJECT/GROUP blocks (PDS31002) and mismatched terminators (PDS31003)", () => {
    const unclosed = `PDS_VERSION_ID = PDS3
OBJECT = IMAGE
  LINES = 100
END
`;
    const unclosedDiags = lintPds3(unclosed);
    assert.ok(unclosedDiags.some((d) => d.id === "PDS31002" && d.severity === "error"));

    const mismatched = `PDS_VERSION_ID = PDS3
OBJECT = IMAGE
  LINES = 100
END_GROUP = IMAGE
END
`;
    const mismatchedDiags = lintPds3(mismatched);
    assert.ok(mismatchedDiags.some((d) => d.id === "PDS31003" && d.severity === "error"));
  });

  it("detects duplicate keywords in scope (PDS32001) and unexpected END_OBJECT (PDS32002)", () => {
    const dup = `PDS_VERSION_ID = PDS3
RECORD_BYTES = 512
RECORD_BYTES = 1024
END
`;
    const dupDiags = lintPds3(dup);
    assert.ok(dupDiags.some((d) => d.id === "PDS32001" && d.severity === "error"));

    const extraEnd = `PDS_VERSION_ID = PDS3
END_OBJECT = GHOST
END
`;
    const extraDiags = lintPds3(extraEnd);
    assert.ok(extraDiags.some((d) => d.id === "PDS32002" && d.severity === "error"));
  });

  it("validates PDS_VERSION_ID (PDS33001 / PDS33002), units (PDS33003), and END (PDS34001)", () => {
    const missingVer = `TARGET_NAME = MARS
END
`;
    assert.ok(lintPds3(missingVer).some((d) => d.id === "PDS33002" && d.severity === "error"));

    const badVer = `PDS_VERSION_ID = PDS2
TARGET_NAME = MARS
END
`;
    assert.ok(lintPds3(badVer).some((d) => d.id === "PDS33001" && d.severity === "error"));

    const emptyUnitAndNoEnd = `PDS_VERSION_ID = PDS3
SLANT_DISTANCE = 100.0 <>
`;
    const diags = lintPds3(emptyUnitAndNoEnd);
    assert.ok(diags.some((d) => d.id === "PDS33003" && d.severity === "error"));
    assert.ok(diags.some((d) => d.id === "PDS34001" && d.severity === "warning"));
  });
});
