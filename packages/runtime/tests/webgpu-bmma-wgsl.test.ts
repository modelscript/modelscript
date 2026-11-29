// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  BMMA_BITPLANE_ZONOTOPE_WGSL,
  BTX_HIERARCHICAL_ROUTER_WGSL,
  BTX_W4A16_ZONOTOPE_WGSL,
  BtxValidationError,
  dispatchBtxExpertProjection,
  packBmmaWeightCpu,
  runBmmaZonotopeCpu,
  validateWgslShaderSource,
} from "../src/index.js";

describe("Multi-Quant BTX WebGPU WGSL Shaders & BMMA Executor", () => {
  it("validates all 3 BTX WGSL compute shaders structurally", () => {
    for (const [name, src] of [
      ["BMMA_BITPLANE_ZONOTOPE_WGSL", BMMA_BITPLANE_ZONOTOPE_WGSL],
      ["BTX_W4A16_ZONOTOPE_WGSL", BTX_W4A16_ZONOTOPE_WGSL],
      ["BTX_HIERARCHICAL_ROUTER_WGSL", BTX_HIERARCHICAL_ROUTER_WGSL],
    ] as const) {
      const res = validateWgslShaderSource(src);
      assert.equal(res.valid, true, `${name} failed WGSL validation: ${res.errors.join("; ")}`);
      assert.equal(res.entryPoint, "main");
    }
  });

  it("executes bipolar 1-bit and ternary 1.58-bit BMMA across Dynamic-m Zonotope slices", () => {
    const outDim = 8;
    const inDim = 64;
    const slices = 3; // center + 2 generators
    const seqLen = 2;

    const weights = new Float32Array(outDim * inDim);
    for (let i = 0; i < weights.length; i++) {
      weights[i] = Math.sin(i * 0.37) * 1.2;
    }
    const inputs = new Float32Array(slices * seqLen * inDim);
    for (let i = 0; i < inputs.length; i++) {
      inputs[i] = Math.cos(i * 0.23);
    }

    const bipolarProj = packBmmaWeightCpu(weights, outDim, inDim, "bipolar-1bit", 32);
    const outBipolar = runBmmaZonotopeCpu(inputs, slices, seqLen, bipolarProj, 8);
    assert.equal(outBipolar.length, slices * seqLen * outDim);
    assert.ok(outBipolar.every((v) => Number.isFinite(v)));

    const ternaryProj = packBmmaWeightCpu(weights, outDim, inDim, "ternary-1.58bit", 32);
    assert.ok(ternaryProj.wMask instanceof Uint32Array);
    const outTernary = runBmmaZonotopeCpu(inputs, slices, seqLen, ternaryProj, 8);
    assert.equal(outTernary.length, slices * seqLen * outDim);
    assert.ok(outTernary.every((v) => Number.isFinite(v)));
  });

  it("refuses dispatchBtxExpertProjection on non-runnable btx-composite packs", () => {
    const proj = packBmmaWeightCpu(new Float32Array(8 * 32).fill(1), 8, 32, "bipolar-1bit", 32);
    const input = new Float32Array(32).fill(0.5);
    assert.throws(
      () =>
        dispatchBtxExpertProjection(
          "@modelscript/thermo-fluid",
          {
            kind: "btx-composite",
            btx: {
              runnable: false,
              baseSeed: { package: "@modelscript/seed-0.6b@^1.0.0", baseSeedCid: "sha256:seed" },
              quantization: { defaultProfile: "bipolar-1bit" },
            },
          },
          input,
          1,
          1,
          proj,
        ),
      (err: unknown) => err instanceof BtxValidationError && err.code === "BTX_ERR_UNALIGNED_MODULE",
    );
  });
});
