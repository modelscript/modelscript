// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test, { describe } from "node:test";
import { lintTNavigatorWorkspace } from "../src/index.js";

describe("@modelscript/tnavigator — Multi-File Workspace Linter", () => {
  test("resolves INCLUDE and PYTHON_SCRIPT/WORKFLOW file references cleanly with zero errors", () => {
    const workspace: Record<string, string> = {
      "file:///study/main.tnav": `RUNSPEC
TITLE
  Multi-File tNavigator Sector Study
/
DIMENS
  4 4 2 /
FIELD
OIL
WATER

GRID
INCLUDE
  'inc/grid.inc' /

PROPS
DENSITY
  52.0 64.0 0.065 /
PVTW
  4000.0 1.025 3.0e-6 0.35 0.0 /
PVDO
  1000.0 1.15 1.45
  4000.0 1.30 0.95 /
SWOF
  0.20 0.00 0.85 5.0
  0.85 0.80 0.00 0.0 /

SOLUTION
PRESSURE
  32*4000.0 /
SWAT
  32*0.22 /

SCHEDULE
INCLUDE
  'inc/wells.inc' /

UNCERTAINTY
  'poro_mult' 'poro' 'UNIFORM' 0.85 1.15 /
/

PYTHON_SCRIPT
  'scripts/post_uq.py' /

WORKFLOW 'workflows/hm_step.inc' /

END
`,
      "file:///study/inc/grid.inc": `DX
  32*100.0 /
DY
  32*100.0 /
DZ
  32*25.0 /
TOPS
  16*8000.0 /
PORO
  32*0.22 /
PERMX
  32*150.0 /
PERMY
  32*150.0 /
PERMZ
  32*30.0 /
`,
      "file:///study/inc/wells.inc": `WELSPECS
  'PROD1' 'G1' 2 2 8050.0 'OIL' /
/
COMPDAT
  'PROD1' 2 2 1 2 'OPEN' 1* 15.0 0.5 /
/
WCONPROD
  'PROD1' 'OPEN' 'ORAT' 1500.0 1* 1* 1* 2000.0 /
/
TSTEP
  30.0 60.0 /
`,
      "file:///study/scripts/post_uq.py": `def post_process(ensemble):
    return ensemble["p50Oil"]
`,
      "file:///study/workflows/hm_step.inc": `HM_OBJECTIVE
  'hm_prod1' 'PROD1' 'WOPR' 1400.0 1.0 /
/
`,
    };

    const diags = lintTNavigatorWorkspace(workspace, "file:///study/main.tnav");
    const errors = diags.filter((d) => d.severity === "error");
    assert.equal(errors.length, 0, `Expected 0 workspace errors, got: ${JSON.stringify(errors)}`);
  });

  test("detects missing INCLUDE and PYTHON_SCRIPT/WORKFLOW targets as TN3001", () => {
    const workspace: Record<string, string> = {
      "file:///study/main.tnav": `RUNSPEC
DIMENS
  4 4 2 /
FIELD
OIL
WATER
GRID
INCLUDE
  'inc/missing_grid.inc' /
PYTHON_SCRIPT
  'scripts/missing_post.py' /
WORKFLOW 'workflows/missing_wf.inc' /
END
`,
    };

    const diags = lintTNavigatorWorkspace(workspace, "file:///study/main.tnav");
    const tn3001 = diags.filter((d) => d.code === "TN3001");
    assert.equal(tn3001.length, 3, `Expected 3 TN3001 missing-file diagnostics, got ${tn3001.length}`);
    assert.ok(tn3001.some((d) => d.message.includes("inc/missing_grid.inc")));
    assert.ok(tn3001.some((d) => d.message.includes("scripts/missing_post.py")));
    assert.ok(tn3001.some((d) => d.message.includes("workflows/missing_wf.inc")));
  });

  test("detects circular INCLUDE / WORKFLOW dependencies as TN3002", () => {
    const workspace: Record<string, string> = {
      "file:///study/main.tnav": `RUNSPEC
DIMENS
  2 2 1 /
FIELD
OIL
WATER
GRID
INCLUDE
  'a.inc' /
END
`,
      "file:///study/a.inc": `PORO
  4*0.20 /
INCLUDE
  'b.inc' /
`,
      "file:///study/b.inc": `PERMX
  4*100.0 /
INCLUDE
  'a.inc' /
`,
    };

    const diags = lintTNavigatorWorkspace(workspace, "file:///study/main.tnav");
    const tn3002 = diags.filter((d) => d.code === "TN3002");
    assert.equal(tn3002.length, 1, "Expected TN3002 cyclic dependency diagnostic");
    assert.ok(tn3002[0]?.message.includes("a.inc"));
    assert.ok(tn3002[0]?.message.includes("b.inc"));
  });

  test("aggregates tNavigator lint errors across included files", () => {
    const workspace: Record<string, string> = {
      "file:///study/main.tnav": `RUNSPEC
DIMENS
  4 4 2 /
FIELD
OIL
WATER
GRID
PORO
  32*0.2 /
PERMX
  32*100.0 /
PERMY
  32*100.0 /
PERMZ
  32*20.0 /
INCLUDE
  'inc/uq_bad.inc' /
END
`,
      "file:///study/inc/uq_bad.inc": `UNCERTAINTY
  'bad_poro' 'poro' 'UNIFORM' 1.5 0.5 /
/
`,
    };

    const diags = lintTNavigatorWorkspace(workspace, "file:///study/main.tnav");
    assert.ok(
      diags.some((d) => d.code === "M9301"),
      "Expected M9301 from included uq_bad.inc",
    );
  });
});
