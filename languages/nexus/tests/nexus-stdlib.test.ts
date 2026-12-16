// SPDX-License-Identifier: AGPL-3.0-or-later

import { globalLibraryRegistry } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getNexusSchemasFromLibraries,
  instantiateNexusWasmModel,
  lookupNexusModelSchema,
  NEXUS_MODEL_SPECS,
  NexusArchetypeId,
  registerBuiltInNexusLibrarySync,
  type NexusModelEvalOutput,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STD_LIB_DIR = path.resolve(__dirname, "../assets/nexus-std-lib");

describe("@modelscript/nexus — Cleanroom Standard Library (modelscript.yaml & WASM Runtime)", () => {
  it("loads @modelscript/nexus-std-lib via modelscript.yaml with symbols, SVG icons, and runtime.wasm", async () => {
    const manifestPath = path.join(STD_LIB_DIR, "modelscript.yaml");
    assert.ok(fs.existsSync(manifestPath), "Expected nexus-std-lib/modelscript.yaml");

    const pkg = await globalLibraryRegistry.loadLibraryFromDir(STD_LIB_DIR);
    assert.ok(pkg, "Expected loadLibraryFromDir to return loaded package");
    assert.equal(pkg.packageName, "@modelscript/nexus-std-lib");
    assert.equal(pkg.manifest.language, "nexus");
    assert.equal(pkg.symbols.length, NEXUS_MODEL_SPECS.length);
    assert.equal(pkg.diagrams.length, NEXUS_MODEL_SPECS.length);
    assert.ok(pkg.wasmBytes && pkg.wasmBytes.byteLength > 0, "Expected compiled runtime.wasm bytes");

    for (const diag of pkg.diagrams) {
      assert.ok(diag.svg && diag.svg.startsWith("<svg"), `Expected SVG icon for ${diag.namePath}`);
      assert.ok(diag.ports.length > 0, `Expected diagram ports for ${diag.namePath}`);
    }
  });

  it("supports zero-I/O sync registration and case-insensitive alias lookup", () => {
    registerBuiltInNexusLibrarySync();
    const schemas = getNexusSchemasFromLibraries();
    assert.ok(schemas.length >= NEXUS_MODEL_SPECS.length);

    assert.equal(lookupNexusModelSchema("BEGGS_BRILL_DP")?.name, "beggs_brill_dp");
    assert.equal(lookupNexusModelSchema("CHOKE_GILBERT")?.name, "choke_gilbert");
    assert.equal(lookupNexusModelSchema("NODAL_RESIDUAL")?.name, "nodal_residual");
    assert.equal(NexusArchetypeId.BEGGS_BRILL_DP, 10);
    assert.equal(NexusArchetypeId.CHOKE_GILBERT, 11);
    assert.equal(NexusArchetypeId.NODAL_RESIDUAL, 12);
  });

  it("evaluates BEGGS_BRILL_DP, CHOKE_GILBERT, and NODAL_RESIDUAL in runtime.wasm", () => {
    // 1. Beggs & Brill multiphase pipeline pressure drop
    const pipeHoriz = instantiateNexusWasmModel({
      modelType: "BEGGS_BRILL_DP",
      params: { diameter: 0.5, length: 2000.0, inclinationDeg: 0.0, roughness: 0.00015 },
    });
    const pipeUphill = instantiateNexusWasmModel({
      modelType: "BEGGS_BRILL_DP",
      params: { diameter: 0.5, length: 2000.0, inclinationDeg: 30.0, roughness: 0.00015 },
    });
    assert.ok(pipeHoriz && pipeUphill);
    assert.equal(pipeHoriz.init(), 0);
    const outH = pipeHoriz.eval({ pIn: 1500.0, qLiquid: 3000.0, qGas: 1800.0, waterCut: 0.15 });
    const outUp = pipeUphill.eval({ pIn: 1500.0, qLiquid: 3000.0, qGas: 1800.0, waterCut: 0.15 });

    assert.ok(outH.out0 > 0.0, `Expected positive dP, got ${outH.out0}`);
    assert.ok(outH.out1 < 1500.0, `Expected pOut < pIn, got ${outH.out1}`);
    assert.ok(outH.out2 > 0.0 && outH.out2 < 1.0, `Expected holdup in (0, 1), got ${outH.out2}`);
    assert.ok(outUp.out0 > outH.out0, `Expected uphill dP (${outUp.out0}) > horizontal dP (${outH.out0})`);

    // 2. Gilbert wellhead choke (critical vs subcritical)
    const choke = instantiateNexusWasmModel({
      modelType: "CHOKE_GILBERT",
      params: { chokeDiam64: 32.0, glr: 600.0 },
    });
    assert.ok(choke);
    assert.equal(choke.init(), 0);
    const crit = choke.eval({ pUp: 1200.0, pDown: 400.0 }); // ratio = 0.333 <= 0.55
    const subcrit = choke.eval({ pUp: 1200.0, pDown: 1000.0 }); // ratio = 0.833 > 0.55
    assert.equal(crit.out2, 1.0, "Expected critical flow flag = 1");
    assert.ok(Math.abs(crit.out0 - crit.out1) < 1e-9);
    assert.equal(subcrit.out2, 0.0, "Expected subcritical flow flag = 0");
    assert.ok(subcrit.out0 > 0.0 && subcrit.out0 < subcrit.out1, "Expected subcritical rate < critical capacity");

    // 3. Nodal residual & Newton convergence using WASM analytical Jacobian
    const nodal = instantiateNexusWasmModel({
      modelType: "NODAL_RESIDUAL",
      params: { r1: 0.02, r2: 0.02, rOut: 0.01, alphaTurb: 0.0015 },
    });
    assert.ok(nodal);
    assert.equal(nodal.init(), 1);
    let pNode: number = 1000.0;
    let residual = Infinity;
    for (let iter = 0; iter < 15; iter++) {
      const ev: NexusModelEvalOutput = nodal.eval({ pNode, pIn1: 2000.0, pIn2: 1800.0, pOut: 400.0, qExt: 0.0 });
      residual = Math.abs(ev.out0);
      assert.ok(ev.out1 < 0.0, "Expected negative Jacobian dF/dP");
      if (residual < 1e-8) break;
      pNode += ev.out2; // Newton step deltaP = -F / (dF/dP)
    }
    assert.ok(residual < 1e-8, `Expected WASM nodal Newton convergence to < 1e-8, got ${residual}`);
    assert.ok(pNode > 400.0 && pNode < 1800.0);
  });
});
