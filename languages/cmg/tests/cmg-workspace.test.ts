// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { cmgLanguage, lintCmgWorkspace } from "../src/index.js";

describe("@modelscript/cmg — Multi-File Workspace Linter (*INCLUDE)", () => {
  it("resolves quoted and unquoted *INCLUDE directives cleanly without diagnostics", () => {
    const files: Record<string, string> = {
      "case/main.dat": `** Multi-file CMG IMEX deck
*RESULTS *SIMULATOR *IMEX
*TITLE1 'Multi-File Workspace Test'
*INUNIT *FIELD
*INCLUDE 'inc/grid.inc'
*INCLUDE wells.inc
*DATE 2026 1 1
*DATE 2026 6 1
*STOP
`,
      "case/inc/grid.inc": `*GRID *CART 6 6 2
*DI *CON 100.0
*DJ *CON 100.0
*DK *CON 20.0
*POR *CON 0.22
*PERMI *CON 150.0
*PERMJ *CON 150.0
*PERMK *CON 25.0
*PRES *CON 3800.0
*SW *CON 0.22
`,
      "case/wells.inc": `*WELL 'PROD1'
*PRODUCER 'PROD1'
*OPERATE *MIN *BHP 1800.0
*PERF *GEO 'PROD1'
  3 3 1 2
`,
    };

    const diags = lintCmgWorkspace(files, "case/main.dat");
    assert.equal(diags.length, 0, `Expected 0 diagnostics, got: ${JSON.stringify(diags)}`);
  });

  it("reports CM3001 when a *INCLUDE target is missing in the workspace", () => {
    const files: Record<string, string> = {
      "main.dat": `*RESULTS *SIMULATOR *IMEX
*GRID *CART 4 4 1
*POR *CON 0.2
*PERMI *CON 100.0
*PERMJ *CON 100.0
*PERMK *CON 10.0
*INCLUDE 'missing_wells.inc'
*STOP
`,
    };

    const diags = lintCmgWorkspace(files, "main.dat");
    const missing = diags.find((d) => d.code === "CM3001");
    assert.ok(missing, `Expected CM3001 diagnostic, got: ${JSON.stringify(diags)}`);
    assert.equal(missing.uri, "main.dat");
    assert.equal(missing.severity, "error");
    assert.ok(missing.message.includes("missing_wells.inc"));
  });

  it("reports CM3002 on circular *INCLUDE chains", () => {
    const files: Record<string, string> = {
      "a.dat": `*RESULTS *SIMULATOR *IMEX
*GRID *CART 4 4 1
*POR *CON 0.2
*PERMI *CON 100.0
*PERMJ *CON 100.0
*PERMK *CON 10.0
*INCLUDE b.inc
`,
      "b.inc": `*INCLUDE 'a.dat'
`,
    };

    const diags = lintCmgWorkspace(files, "a.dat");
    const cyc = diags.find((d) => d.code === "CM3002");
    assert.ok(cyc, `Expected CM3002 cycle diagnostic, got: ${JSON.stringify(diags)}`);
    assert.equal(cyc.severity, "error");
    assert.ok(cyc.message.includes("a.dat") && cyc.message.includes("b.inc"));
  });

  it("surfaces semantic lint errors from included files using UnifiedWorkspace", () => {
    const ws = new UnifiedWorkspace(cmgLanguage);
    ws.setDocument(
      "file:///proj/main.dat",
      `*RESULTS *SIMULATOR *IMEX
*GRID *CART 4 4 2
*POR *CON 0.2
*PERMI *CON 100.0
*PERMJ *CON 100.0
*PERMK *CON 10.0
*INCLUDE 'bad_wells.inc'
`,
    );
    ws.setDocument(
      "file:///proj/bad_wells.inc",
      `*WELL 'P_OOB'
*PRODUCER 'P_OOB'
*PERF *GEO 'P_OOB'
  10 10 1 2
`,
    );

    const diags = lintCmgWorkspace(ws, "file:///proj/main.dat");
    assert.ok(
      diags.some((d) => d.code === "M9409"),
      `Expected M9409 perforation out-of-bounds diagnostic, got: ${JSON.stringify(diags)}`,
    );
  });
});
