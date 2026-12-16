// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnifiedWorkspace } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test, { describe } from "node:test";
import { fileURLToPath } from "node:url";
import { lintNexusWorkspace, nexusLanguage } from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

describe("@modelscript/nexus — Multi-File Workspace Linter", () => {
  test("validates multi-file .fcs example directory with zero diagnostics", () => {
    const exDir = path.join(EXAMPLES_DIR, "01-coupled-offshore-network");
    const ws = new UnifiedWorkspace(nexusLanguage);
    for (const file of fs.readdirSync(exDir)) {
      if (file.endsWith(".fcs") || file.endsWith(".dat")) {
        ws.setDocument(file, fs.readFileSync(path.join(exDir, file), "utf-8"));
      }
    }

    const diags = lintNexusWorkspace(ws, "field.fcs");
    assert.equal(diags.length, 0, `Expected 0 workspace diagnostics, got: ${JSON.stringify(diags)}`);
  });

  test("resolves all .fcs keywords (PVT_FILE, RELPERM_FILE, EQUIL_FILE, INCLUDE, etc.) cleanly", () => {
    const diags = lintNexusWorkspace(
      {
        "master.fcs": `TITLE Complete FCS Project
ENGLISH
RUNCONTROL_FILE rc.dat
GRID_FILE grid.dat
PVT_FILE pvt.dat
RELPERM_FILE relperm.dat
EQUIL_FILE equil.dat
WELLS_FILE wells.dat
SURFACE_FILE surface.dat
RECURRENT_FILE rec.dat
`,
        "rc.dat": `TIME 30 60`,
        "grid.dat": `GRID 5 5 2
DX CON 100.0
DY CON 100.0
DZ CON 20.0
PORO CON 0.20
PERMX CON 150.0
PERMY CON 150.0
PERMZ CON 20.0
`,
        "pvt.dat": `! Black-oil PVT table
PRESSURE CON 4000.0
`,
        "relperm.dat": `! Corey relative permeability
INCLUDE sw_init.inc
`,
        "sw_init.inc": `SWINIT CON 0.22`,
        "equil.dat": `PINIT CON 4100.0`,
        "wells.dat": `WELLSPEC P1
  2 2 1 0.25 0.0
ENDWELLSPEC
`,
        "surface.dat": `NODES
  WH1 WELLHEAD 0.0 NA
  SEP1 SEPARATOR 0.0 250.0
ENDNODES
CONNS
  L1 WH1 SEP1 6.0 1000.0
ENDCONNS
WELLHEAD
  P1 WH1
ENDWELLHEAD
`,
        "rec.dat": `TIME 90 180
END
`,
      },
      "master.fcs",
    );

    assert.equal(diags.length, 0, `Unexpected diagnostics: ${JSON.stringify(diags)}`);
  });

  test("detects missing referenced files (NX3001) and cross-file lint errors", () => {
    const diags = lintNexusWorkspace(
      {
        "field.fcs": `TITLE Broken Workspace
GRID_FILE missing_grid.dat
WELLS_FILE wells.dat
SURFACE_FILE surface.dat
`,
        "wells.dat": `WELLSPEC P1
  2 2 1 0.25 0.0
ENDWELLSPEC
`,
        "surface.dat": `NODES
  WH1 WELLHEAD 0.0 NA
ENDNODES
WELLHEAD
  P1 WH1
ENDWELLHEAD
`,
      },
      "field.fcs",
    );

    assert.ok(
      diags.some((d) => d.code === "NX3001" && d.uri === "field.fcs"),
      "Expected NX3001 missing file",
    );
    assert.ok(
      diags.some((d) => d.code === "M9507"),
      "Expected M9507 missing sink from assembled deck",
    );
    assert.ok(
      diags.some((d) => d.code === "M9510"),
      "Expected M9510 disconnected wellhead from assembled deck",
    );
  });

  test("detects circular .fcs / INCLUDE dependencies (NX3002)", () => {
    const diags = lintNexusWorkspace(
      {
        "field.fcs": `TITLE Cyclic Project
GRID_FILE a.dat
`,
        "a.dat": `NX 4
NY 4
NZ 1
INCLUDE b.dat
`,
        "b.dat": `PORO 0.2
INCLUDE a.dat
`,
      },
      "field.fcs",
    );

    const cyc = diags.find((d) => d.code === "NX3002");
    assert.ok(cyc, "Expected NX3002 circular reference diagnostic");
    assert.ok(cyc.message.includes("a.dat") && cyc.message.includes("b.dat"));
  });
});
