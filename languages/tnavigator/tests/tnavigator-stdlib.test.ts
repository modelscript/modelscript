// SPDX-License-Identifier: AGPL-3.0-or-later

import { globalLibraryRegistry } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  getTNavigatorSchemasFromLibraries,
  instantiateTNavigatorWasmModel,
  lookupTNavigatorModelSchema,
  registerBuiltInTNavigatorLibrarySync,
  TNAVIGATOR_MODEL_SPECS,
  TNavigatorArchetypeId,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STD_LIB_DIR = path.resolve(__dirname, "../assets/tnavigator-std-lib");

describe("@modelscript/tnavigator — Cleanroom Standard Library (modelscript.yaml & WASM Runtime)", () => {
  it("loads @modelscript/tnavigator-std-lib via modelscript.yaml with symbols, SVG icons, and runtime.wasm", async () => {
    const manifestPath = path.join(STD_LIB_DIR, "modelscript.yaml");
    assert.ok(fs.existsSync(manifestPath), "Expected tnavigator-std-lib/modelscript.yaml");

    const pkg = await globalLibraryRegistry.loadLibraryFromDir(STD_LIB_DIR);
    assert.ok(pkg, "Expected loadLibraryFromDir to return loaded package");
    assert.equal(pkg.packageName, "@modelscript/tnavigator-std-lib");
    assert.equal(pkg.manifest.language, "tnavigator");
    assert.equal(pkg.symbols.length, TNAVIGATOR_MODEL_SPECS.length);
    assert.equal(pkg.diagrams.length, TNAVIGATOR_MODEL_SPECS.length);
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
    registerBuiltInTNavigatorLibrarySync();
    const schemas = getTNavigatorSchemasFromLibraries();
    assert.ok(schemas.length >= TNAVIGATOR_MODEL_SPECS.length);

    assert.equal(lookupTNavigatorModelSchema("LHS_QUANTILE")?.name, "lhs_quantile");
    assert.equal(lookupTNavigatorModelSchema("tnavigator:lhs_quantile")?.name, "lhs_quantile");
    assert.equal(lookupTNavigatorModelSchema("HM_RMSE")?.name, "hm_rmse");
    assert.equal(lookupTNavigatorModelSchema("HM_OBJECTIVE")?.name, "hm_rmse");
    assert.equal(lookupTNavigatorModelSchema("ARITH_MULT")?.name, "arith_mult");
    assert.equal(lookupTNavigatorModelSchema("ARITHMETIC")?.name, "arith_mult");
  });

  it("evaluates LHS_QUANTILE, HM_RMSE, and ARITH_MULT cleanroom kernels in runtime.wasm", () => {
    // 1. LHS_QUANTILE (Uniform, Triangular, Normal) + running stats
    const lhsUniform = instantiateTNavigatorWasmModel({
      modelType: "LHS_QUANTILE",
      params: { distKind: 0, minVal: 0.8, maxVal: 1.2, meanOrMode: 1.0, stdDev: 0.1 },
    });
    assert.ok(lhsUniform, "Expected LHS_QUANTILE WASM instance");
    assert.equal(lhsUniform.archetypeId, TNavigatorArchetypeId.LHS_QUANTILE);
    assert.equal(lhsUniform.init(), 3);
    const uLow = lhsUniform.eval({ u: 0.25 });
    const uHigh = lhsUniform.eval({ u: 0.75 });
    assert.ok(Math.abs(uLow.out0 - 0.9) < 1e-9, `Expected uniform Q(0.25)=0.9, got ${uLow.out0}`);
    assert.ok(Math.abs(uHigh.out0 - 1.1) < 1e-9, `Expected uniform Q(0.75)=1.1, got ${uHigh.out0}`);
    assert.ok(Math.abs(uHigh.out2 - 1.0) < 1e-9, `Expected running mean=1.0, got ${uHigh.out2}`);
    assert.ok(Math.abs(uHigh.out3 - 0.1) < 1e-9, `Expected running stdDev=0.1, got ${uHigh.out3}`);

    const lhsNormal = instantiateTNavigatorWasmModel({
      modelType: "LHS_QUANTILE",
      params: { distKind: 2, minVal: 0.5, maxVal: 1.5, meanOrMode: 1.0, stdDev: 0.15 },
    });
    assert.ok(lhsNormal);
    lhsNormal.init();
    const nMid = lhsNormal.eval({ u: 0.5 });
    const nUp = lhsNormal.eval({ u: 0.841344746 });
    assert.ok(Math.abs(nMid.out0 - 1.0) < 1e-6, `Expected normal median=1.0, got ${nMid.out0}`);
    assert.ok(Math.abs(nUp.out0 - 1.15) < 1e-3, `Expected normal +1 sigma=1.15, got ${nUp.out0}`);

    // 2. HM_RMSE cumulative weighted RMSE & residual
    const hm = instantiateTNavigatorWasmModel({
      modelType: "HM_RMSE",
      params: { observedValue: 1800.0, weight: 1.0, obsSigma: 50.0, singleStep: 0.0 },
    });
    assert.ok(hm, "Expected HM_RMSE WASM instance");
    assert.equal(hm.archetypeId, TNavigatorArchetypeId.HM_RMSE);
    assert.equal(hm.init(), 4);
    const r1 = hm.eval({ simValue: 1850.0 }); // residual=+50, stepSq=2500, rmse=50
    assert.ok(Math.abs(r1.out0 - 50.0) < 1e-9, `Expected rmse=50, got ${r1.out0}`);
    assert.ok(Math.abs(r1.out1 - 50.0) < 1e-9, `Expected residual=50, got ${r1.out1}`);
    assert.ok(Math.abs(r1.out3 - 1.0) < 1e-9, `Expected normalized sq error=1.0, got ${r1.out3}`);
    const r2 = hm.eval({ simValue: 1700.0, obsValue: 1800.0, weight: 3.0 }); // residual=-100, stepSq=30000, sumSq=32500, sumW=4, rmse=sqrt(8125)
    const expectedRmse2 = Math.sqrt(32500.0 / 4.0);
    assert.ok(Math.abs(r2.out0 - expectedRmse2) < 1e-9, `Expected rmse=${expectedRmse2}, got ${r2.out0}`);
    assert.ok(Math.abs(r2.out1 - -100.0) < 1e-9);

    // 3. ARITH_MULT grid arithmetic scaling and clamping
    const arith = instantiateTNavigatorWasmModel({
      modelType: "ARITH_MULT",
      params: { scale: 1.15, offset: 0.0, exponent: 1.0, minBound: 0.05, maxBound: 0.35 },
    });
    assert.ok(arith, "Expected ARITH_MULT WASM instance");
    assert.equal(arith.archetypeId, TNavigatorArchetypeId.ARITH_MULT);
    assert.equal(arith.init(), 2);
    const a1 = arith.eval({ baseValue: 0.2, multiplier: 1.0 });
    assert.ok(Math.abs(a1.out0 - 0.23) < 1e-9, `Expected 0.2 * 1.15 = 0.23, got ${a1.out0}`);
    assert.equal(a1.out3, 0.0, "Expected unclamped flag 0.0");

    const aClamped = arith.eval({ baseValue: 0.35, multiplier: 1.2 });
    assert.ok(Math.abs(aClamped.out0 - 0.35) < 1e-9, `Expected upper clamped 0.35, got ${aClamped.out0}`);
    assert.ok(aClamped.out1 > 0.35, "Expected raw unclamped > 0.35");
    assert.equal(aClamped.out3, 1.0, "Expected clamped flag 1.0");
  });
});
