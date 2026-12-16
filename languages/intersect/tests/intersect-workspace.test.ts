// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { lintIntersectWorkspace } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const MASTER_IXF = `RUNSPEC
TITLE
  Multi-File INTERSECT Field Workspace
/
DIMENS
  4 4 2 /
FIELD
OIL
WATER

GRID
INCLUDE
  'includes/grid.grdecl' /

PROPS
PVDO
  1000.0 1.12 1.40
  3000.0 1.20 1.15 /
SWOF
  0.20 0.00 0.90 4.0
  0.80 0.78 0.00 0.0 /

SOLUTION
PRESSURE
  32*3800.0 /

SCHEDULE
WELSPECS
  'PROD1' 'G1' 2 2 7550.0 'OIL' /
  'INJ1'  'G1' 4 4 7550.0 'WATER' /
/
COMPDAT
  'PROD1' 2 2 1 2 'OPEN' 1* 12.0 0.5 /
  'INJ1'  4 4 1 2 'OPEN' 1* 15.0 0.5 /
/
WCONPROD
  'PROD1' 'OPEN' 'ORAT' 2000.0 1* 1* 1* 1800.0 /
/

MODEL_DEFINITION "MultiFileField" {
  FIELD_MANAGEMENT "MainFM" {
    IXPY_FILE = "control.ixpy"
  }
}

TSTEP
  30.0 30.0 /
END
`;

const GRID_GRDECL = `DX
  32*100.0 /
DY
  32*100.0 /
DZ
  32*20.0 /
PORO
  32*0.22 /
PERMX
  32*200.0 /
PERMY
  32*200.0 /
PERMZ
  32*40.0 /
`;

describe("@modelscript/intersect — Multi-File Workspace Linter", () => {
  it("resolves INCLUDE and IXPY_FILE sidecar references cleanly with 0 diagnostics", () => {
    const controlIxpyPath = path.resolve(__dirname, "../examples/02-ixpy-watercut-control/control.ixpy");
    const controlIxpy = fs.readFileSync(controlIxpyPath, "utf-8");

    const diags = lintIntersectWorkspace(
      {
        "file:///project/master.ixf": MASTER_IXF,
        "file:///project/includes/grid.grdecl": GRID_GRDECL,
        "file:///project/control.ixpy": controlIxpy,
      },
      "file:///project/master.ixf",
    );

    assert.equal(diags.length, 0, JSON.stringify(diags));
  });

  it("supports IMPORT_IXPY directive and detects undefined wells/negative constraints across merged deck + IxPy", () => {
    const masterWithImport = MASTER_IXF.replace(`IXPY_FILE = "control.ixpy"`, `IMPORT_IXPY "scripts/fm_policy.ixpy"`);
    const badIxpy = `
w = fm.get_well("UNKNOWN_WELL")
w.set_constraint("ORAT", -100.0)
`;

    const diags = lintIntersectWorkspace(
      {
        "file:///project/master.ixf": masterWithImport,
        "file:///project/includes/grid.grdecl": GRID_GRDECL,
        "file:///project/scripts/fm_policy.ixpy": badIxpy,
      },
      "file:///project/master.ixf",
    );

    assert.ok(diags.some((d) => d.code === "9201" && d.rule === "ixpy-undefined-well"));
    assert.ok(diags.some((d) => d.code === "9203" && d.rule === "ixpy-invalid-constraint"));
  });

  it("detects missing INCLUDE and IxPy sidecar targets with IX3001", () => {
    const diags = lintIntersectWorkspace(
      {
        "file:///project/master.ixf": MASTER_IXF,
      },
      "file:///project/master.ixf",
    );

    const missing = diags.filter((d) => d.code === "IX3001");
    assert.equal(missing.length, 2, JSON.stringify(diags));
    assert.ok(missing.some((d) => d.message.includes("includes/grid.grdecl")));
    assert.ok(missing.some((d) => d.message.includes("control.ixpy")));
  });

  it("detects circular INCLUDE / IMPORT_IXPY dependencies with IX3002", () => {
    const aIxf = `RUNSPEC
DIMENS
  2 2 1 /
GRID
INCLUDE
  'b.inc' /
SCHEDULE
END`;
    const bInc = `INCLUDE
  'a.ixf' /
`;

    const diags = lintIntersectWorkspace(
      new Map([
        ["file:///project/a.ixf", aIxf],
        ["file:///project/b.inc", bInc],
      ]),
      "file:///project/a.ixf",
    );

    const cycleDiag = diags.find((d) => d.code === "IX3002");
    assert.ok(cycleDiag, `Expected IX3002 cycle diagnostic, got ${JSON.stringify(diags)}`);
    assert.equal(cycleDiag.rule, "cyclic-intersect-include");
  });
});
