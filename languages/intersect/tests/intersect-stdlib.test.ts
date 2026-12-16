// SPDX-License-Identifier: AGPL-3.0-or-later

import { globalLibraryRegistry } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  INTERSECT_MODEL_SPECS,
  getIntersectSchemasFromLibraries,
  instantiateIntersectWasmModel,
  lookupIntersectModelSchema,
  registerBuiltInIntersectLibrarySync,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STD_LIB_DIR = path.resolve(__dirname, "../assets/intersect-std-lib");

describe("@modelscript/intersect — Cleanroom Standard Library (modelscript.yaml & WASM Runtime)", () => {
  it("loads @modelscript/intersect-std-lib via modelscript.yaml with symbols, SVG icons, and runtime.wasm", async () => {
    const manifestPath = path.join(STD_LIB_DIR, "modelscript.yaml");
    assert.ok(fs.existsSync(manifestPath), "Expected intersect-std-lib/modelscript.yaml");

    const pkg = await globalLibraryRegistry.loadLibraryFromDir(STD_LIB_DIR);
    assert.ok(pkg, "Expected loadLibraryFromDir to return loaded package");
    assert.equal(pkg.packageName, "@modelscript/intersect-std-lib");
    assert.equal(pkg.manifest.language, "intersect");
    assert.equal(pkg.symbols.length, INTERSECT_MODEL_SPECS.length);
    assert.equal(pkg.diagrams.length, INTERSECT_MODEL_SPECS.length);
    assert.ok(pkg.wasmBytes && pkg.wasmBytes.byteLength > 0, "Expected compiled runtime.wasm bytes");

    for (const diag of pkg.diagrams) {
      assert.ok(diag.svg && diag.svg.startsWith("<svg"), `Expected SVG icon for ${diag.namePath}`);
      assert.ok(diag.ports.length > 0, `Expected diagram ports for ${diag.namePath}`);
    }
    for (const sym of pkg.symbols) {
      const prov = (sym.metadata as Record<string, unknown> | undefined)?.["provenance"];
      assert.ok(typeof prov === "string" && prov.length > 5, `Expected provenance citation for ${sym.namePath}`);
    }
  });

  it("supports zero-I/O sync registration and case-insensitive alias lookup", () => {
    registerBuiltInIntersectLibrarySync();
    const schemas = getIntersectSchemasFromLibraries();
    assert.ok(schemas.length >= INTERSECT_MODEL_SPECS.length);

    assert.equal(lookupIntersectModelSchema("IX_PEACEMAN_WI")?.name, "ix_peaceman_wi");
    assert.equal(lookupIntersectModelSchema("IX_FM_RATE_CLAMP")?.name, "ix_fm_rate_clamp");
    assert.equal(lookupIntersectModelSchema("IX_VFP_BHP_LIFT")?.name, "ix_vfp_bhp_lift");
  });

  it("evaluates IX_PEACEMAN_WI, IX_FM_RATE_CLAMP, and IX_VFP_BHP_LIFT in runtime.wasm", () => {
    // 1. Peaceman WI
    const peaceman = instantiateIntersectWasmModel({
      modelType: "IX_PEACEMAN_WI",
      params: { kx: 100.0, ky: 100.0, h: 50.0, dx: 100.0, dy: 100.0, rw: 0.25, skin: 0.5, unitFactor: 1.0 },
    });
    assert.ok(peaceman, "Expected IX_PEACEMAN_WI WASM instance");
    peaceman.init();
    const pmOut = peaceman.eval({ pressure: 3000.0, bhp: 2000.0, mobility: 0.5 });
    const expectedRo = 0.14 * Math.sqrt(100.0 * 100.0 + 100.0 * 100.0);
    const expectedWi = (2.0 * Math.PI * 100.0 * 50.0) / (Math.log(expectedRo / 0.25) + 0.5);
    assert.ok(Math.abs(pmOut.out1 - expectedRo) < 1e-6);
    assert.ok(Math.abs(pmOut.out0 - expectedWi) < 1e-6);
    assert.ok(Math.abs(pmOut.out2 - expectedWi * 0.5 * 1000.0) < 1e-4);

    // 2. IxPy FM Rate Clamp (rate/BHP/watercut clamping)
    const fm = instantiateIntersectWasmModel({
      modelType: "IX_FM_RATE_CLAMP",
      params: {
        maxOilRate: 1500.0,
        minBhp: 2000.0,
        maxWaterCut: 0.6,
        maxGasRate: 800.0,
        wellIndex: 10.0,
        shutFlag: 0.0,
      },
    });
    assert.ok(fm, "Expected IX_FM_RATE_CLAMP WASM instance");
    assert.equal(fm.init(), 1);

    // Rate capped at maxOilRate = 1500
    const fmRate = fm.eval({ pressure: 3500.0, mobility: 1.0, rateIn: 2500.0, waterCut: 0.2, gor: 400.0 });
    assert.ok(Math.abs(fmRate.out0 - 1500.0) < 1e-9);
    assert.ok(fmRate.out1 >= 2000.0);
    assert.equal(fmRate.out3, 1.0);

    // Water cut exceeds maxWaterCut = 0.6 -> shut-in (out0 = 0, out3 = 2)
    const fmShut = fm.eval({ pressure: 3500.0, mobility: 1.0, rateIn: 2500.0, waterCut: 0.75, gor: 400.0 });
    assert.equal(fmShut.out0, 0.0);
    assert.equal(fmShut.out3, 2.0);

    // 3. VFP BHP Lift Curve (analytical + 2D bilinear table)
    const vfp = instantiateIntersectWasmModel({
      modelType: "IX_VFP_BHP_LIFT",
      params: { depth: 8000.0, gradHydro: 0.35, fricCoeff: 1.5e-5, thpMin: 150.0 },
    });
    assert.ok(vfp, "Expected IX_VFP_BHP_LIFT WASM instance");
    vfp.init();
    const vfpOut = vfp.eval({ rateIn: 1000.0, thp: 250.0, bhp: 3200.0 });
    assert.ok(Math.abs(vfpOut.out2 - 2800.0) < 1e-6);
    assert.ok(Math.abs(vfpOut.out3 - 15.0) < 1e-6);
    assert.ok(Math.abs(vfpOut.out1 - (250.0 + 2800.0 + 15.0)) < 1e-6);
  });
});
