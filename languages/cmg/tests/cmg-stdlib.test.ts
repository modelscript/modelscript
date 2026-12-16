// SPDX-License-Identifier: AGPL-3.0-or-later

import { globalLibraryRegistry } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  CMG_MODEL_SPECS,
  CmgArchetypeId,
  buildCmgSchemas,
  getCmgSchemasFromLibraries,
  instantiateCmgWasmModel,
  lookupCmgModelSchema,
  registerBuiltInCmgLibrarySync,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STD_LIB_DIR = path.resolve(__dirname, "../assets/cmg-std-lib");

describe("@modelscript/cmg — Cleanroom Standard Library (@modelscript/cmg-std-lib)", () => {
  it("loads @modelscript/cmg-std-lib via modelscript.yaml with symbols, SVG icons, and runtime.wasm", async () => {
    const manifestPath = path.join(STD_LIB_DIR, "modelscript.yaml");
    assert.ok(fs.existsSync(manifestPath), "Expected cmg-std-lib/modelscript.yaml");

    const pkg = await globalLibraryRegistry.loadLibraryFromDir(STD_LIB_DIR);
    assert.ok(pkg, "Expected loadLibraryFromDir to return loaded package");
    assert.equal(pkg.packageName, "@modelscript/cmg-std-lib");
    assert.equal(pkg.manifest.language, "cmg");
    assert.equal(pkg.symbols.length, CMG_MODEL_SPECS.length);
    assert.equal(pkg.diagrams.length, CMG_MODEL_SPECS.length);
    assert.ok(pkg.wasmBytes && pkg.wasmBytes.byteLength > 0, "Expected compiled runtime.wasm bytes");

    for (const diag of pkg.diagrams) {
      assert.ok(diag.svg && diag.svg.startsWith("<svg"), `Expected cleanroom SVG icon for ${diag.namePath}`);
      assert.ok(diag.ports.length > 0, `Expected diagram ports for ${diag.namePath}`);
    }
    for (const sym of pkg.symbols) {
      const prov = (sym.metadata as Record<string, unknown> | undefined)?.["provenance"];
      assert.ok(typeof prov === "string" && prov.length > 5, `Expected public provenance citation for ${sym.namePath}`);
    }
  });

  it("supports zero-I/O sync registration and case-insensitive alias lookup", () => {
    registerBuiltInCmgLibrarySync();
    const schemas = getCmgSchemasFromLibraries();
    assert.equal(schemas.length, buildCmgSchemas().length);

    assert.equal(lookupCmgModelSchema("PR_EOS_Z")?.name, "pr_eos_z");
    assert.equal(lookupCmgModelSchema("cmg_pr_eos_z")?.extra?.["archetypeId"], CmgArchetypeId.PR_EOS_Z);
    assert.equal(lookupCmgModelSchema("STARS_ARRHENIUS")?.name, "stars_arrhenius");
    assert.equal(lookupCmgModelSchema("WARREN_ROOT_TRANSFER")?.name, "warren_root_transfer");
  });

  it("evaluates PR_EOS_Z, STARS_ARRHENIUS, and WARREN_ROOT_TRANSFER in runtime.wasm", () => {
    // 1. Peng-Robinson & SRK Cubic EOS Z-factor
    const prEos = instantiateCmgWasmModel({
      modelType: "PR_EOS_Z",
      params: { pcKpa: 7380.0, tcK: 304.2, acentric: 0.225, eosType: 0.0 },
    });
    assert.ok(prEos, "Expected PR_EOS_Z WASM instance");
    assert.equal(prEos.init(), 0);
    const eosOut = prEos.eval({ pressure: 22000.0, temperature: 358.15 });
    assert.ok(eosOut.out0 > 0.2 && eosOut.out0 < 1.3, `Expected physical Z in (0.2, 1.3), got ${eosOut.out0}`);
    assert.ok(eosOut.out1 > 0 && eosOut.out2 > 0, "Expected positive dimensionless A and B");
    assert.ok(eosOut.out3 > 0, "Expected positive molar density");

    // 2. STARS Arrhenius kinetics & thermal viscosity thinning
    const arrh = instantiateCmgWasmModel({
      modelType: "STARS_ARRHENIUS",
      params: {
        freqFactor: 1.0e5,
        activationEnergy: 42000.0,
        enthalpy: 180000.0,
        muBase: 25.0,
        tRefK: 338.15,
        viscBeta: 2200.0,
      },
    });
    assert.ok(arrh, "Expected STARS_ARRHENIUS WASM instance");
    assert.equal(arrh.init(), 1);
    const coldOut = arrh.eval({ temperature: 338.15, dt: 1.0, concentration: 1.0 });
    const hotOut = arrh.eval({ temperature: 500.0, dt: 1.0, concentration: 1.0 });
    assert.ok(hotOut.out0 > coldOut.out0, "Expected Arrhenius rate constant to increase with temperature");
    assert.ok(hotOut.out1 > coldOut.out1, "Expected exothermic heat rate to increase with temperature");
    assert.ok(hotOut.out2 < coldOut.out2, "Expected oil viscosity to thin at higher temperature");
    assert.ok(hotOut.out3 > coldOut.out3, "Expected cumulative reaction extent to advance over dt");

    // 3. Warren-Root dual-porosity matrix-fracture transfer
    const wr = instantiateCmgWasmModel({
      modelType: "WARREN_ROOT_TRANSFER",
      params: {
        kMatrix: 12.0,
        dxFrac: 4.0,
        dyFrac: 4.0,
        dzFrac: 2.0,
        muOil: 1.5,
        vBulk: 6250.0,
        cDarcy: 8.527e-5,
        vpMatCt: 0.01,
        pMatInit: 15000.0,
      },
    });
    assert.ok(wr, "Expected WARREN_ROOT_TRANSFER WASM instance");
    assert.equal(wr.init(), 2);
    const expectedSigma = 4.0 * (1.0 / 16.0 + 1.0 / 16.0 + 1.0 / 4.0);
    const wrStep1 = wr.eval({ pFracture: 12000.0, dt: 2.0 });
    assert.ok(
      Math.abs(wrStep1.out1 - expectedSigma) < 1e-9,
      `Expected Kazemi sigma=${expectedSigma}, got ${wrStep1.out1}`,
    );
    assert.ok(wrStep1.out0 > 0, `Expected positive matrix->fracture transfer rate, got ${wrStep1.out0}`);
    assert.ok(
      wrStep1.out2 < 15000.0 && wrStep1.out2 > 12000.0,
      `Expected matrix pressure depletion, got ${wrStep1.out2}`,
    );
    const wrStep2 = wr.eval({ pFracture: 12000.0, dt: 2.0 });
    assert.ok(wrStep2.out2 < wrStep1.out2, "Expected continued matrix pressure depletion on step 2");
    assert.ok(wrStep2.out0 < wrStep1.out0, "Expected declining matrix-fracture transfer rate");
  });
});
