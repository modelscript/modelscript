// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as THREE from "three";
import {
  computeStreamlineArrowCount,
  createMetallicCaeMaterial,
  getColormapLutTexture,
  samplePolylinePose,
  type MetallicCaeUniforms,
  type VtkColormapId,
} from "../src/VtkRenderer";

describe("@modelscript/cad-viewer VtkRenderer metallic PBR shader", () => {
  it("generates and caches 256x1 sRGB RGBA LUT textures for all scientific colormaps", () => {
    const colormaps: VtkColormapId[] = ["turbo", "viridis", "plasma", "coolwarm"];

    for (const cmap of colormaps) {
      const tex = getColormapLutTexture(cmap);
      assert.equal(getColormapLutTexture(cmap), tex, `Expected cached LUT instance for ${cmap}`);
      assert.equal(tex.format, THREE.RGBAFormat);
      assert.equal(tex.colorSpace, THREE.SRGBColorSpace);
      assert.equal(tex.image.width, 256);
      assert.equal(tex.image.height, 1);

      const data = tex.image.data as Uint8Array;
      assert.equal(data.length, 256 * 4);

      const start = [data[0]!, data[1]!, data[2]!];
      const midIdx = 128 * 4;
      const mid = [data[midIdx]!, data[midIdx + 1]!, data[midIdx + 2]!];
      const endIdx = 255 * 4;
      const end = [data[endIdx]!, data[endIdx + 1]!, data[endIdx + 2]!];

      const diffStartMid =
        Math.abs(start[0]! - mid[0]!) + Math.abs(start[1]! - mid[1]!) + Math.abs(start[2]! - mid[2]!);
      const diffMidEnd = Math.abs(mid[0]! - end[0]!) + Math.abs(mid[1]! - end[1]!) + Math.abs(mid[2]! - end[2]!);
      assert.ok(diffStartMid > 20, `Expected non-degenerate start->mid transition for ${cmap}`);
      assert.ok(diffMidEnd > 20, `Expected non-degenerate mid->end transition for ${cmap}`);
      assert.equal(data[endIdx + 3], 255);
    }
  });

  it("creates a physical metallic CAE material and injects per-fragment LUT uniforms cleanly", () => {
    const mat = createMetallicCaeMaterial(null, {
      colormap: "turbo",
      opacity: 0.92,
      metalBlendThreshold: 0.14,
      colormapOpacity: 0.85,
    });

    assert.ok(mat instanceof THREE.MeshPhysicalMaterial);
    assert.ok(mat.metalness >= 0.8, `Expected metallic base >= 0.8, got ${mat.metalness}`);
    assert.ok(mat.anisotropy > 0, `Expected anisotropic highlights, got ${mat.anisotropy}`);
    assert.ok(mat.clearcoat > 0, `Expected clearcoat sheen, got ${mat.clearcoat}`);
    assert.equal(mat.customProgramCacheKey(), "modelscript-cae-metallic-pbr-v1");
    assert.equal(mat.transparent, true);
    assert.equal(mat.opacity, 0.92);

    const uniforms = mat.userData.caeUniforms as MetallicCaeUniforms;
    assert.ok(uniforms);
    assert.equal(uniforms.uCaeLut.value, getColormapLutTexture("turbo"));
    assert.equal(uniforms.uMetalBlendThreshold.value, 0.14);
    assert.equal(uniforms.uColormapOpacity.value, 0.85);
    assert.equal(uniforms.uCaeEnabled.value, 1.0);

    const mockShader = {
      uniforms: {} as Record<string, { value: unknown }>,
      vertexShader: THREE.ShaderLib.physical.vertexShader,
      fragmentShader: THREE.ShaderLib.physical.fragmentShader,
    };

    mat.onBeforeCompile(mockShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);

    assert.ok(mockShader.uniforms.uCaeLut);
    assert.ok(mockShader.uniforms.uMetalBlendThreshold);
    assert.ok(mockShader.uniforms.uColormapOpacity);
    assert.ok(mockShader.uniforms.uCaeEnabled);

    assert.ok(mockShader.vertexShader.includes("attribute float aScalarNorm;"));
    assert.ok(mockShader.vertexShader.includes("vScalarNorm = aScalarNorm;"));

    assert.ok(mockShader.fragmentShader.includes("uniform sampler2D uCaeLut;"));
    assert.ok(mockShader.fragmentShader.includes("float caeFieldMask ="));
    assert.ok(
      mockShader.fragmentShader.includes("diffuseColor.rgb = mix(diffuseColor.rgb, caeLutColor, caeFieldMask);"),
    );
    assert.ok(mockShader.fragmentShader.includes("roughnessFactor = mix(roughnessFactor,"));
    assert.ok(mockShader.fragmentShader.includes("metalnessFactor = mix(metalnessFactor,"));

    mat.dispose();
  });

  it("computes streamline arrow counts and interpolates pose, tangent, and color along polylines", () => {
    const line1 = new Float32Array([0, 0, 0, 1, 0, 0, 1, 1, 0]);
    const cols1 = new Float32Array([0, 0, 1, 0.5, 0.5, 0, 1, 0, 0]);
    const degenerate = new Float32Array([0, 0, 0]);

    assert.equal(computeStreamlineArrowCount([line1, degenerate], 3), 3);

    const pos = new THREE.Vector3();
    const dir = new THREE.Vector3();
    const color = new THREE.Color();

    // First segment (t = 0.25 -> midpoint of (0,0,0)->(1,0,0))
    samplePolylinePose(line1, cols1, 0.25, pos, dir, color);
    assert.ok(Math.abs(pos.x - 0.5) < 1e-6 && Math.abs(pos.y) < 1e-6);
    assert.ok(Math.abs(dir.x - 1) < 1e-6 && Math.abs(dir.y) < 1e-6 && Math.abs(dir.length() - 1) < 1e-6);
    assert.ok(Math.abs(color.r - 0.25) < 1e-6 && Math.abs(color.b - 0.5) < 1e-6);

    // Second segment (t = 0.75 -> midpoint of (1,0,0)->(1,1,0))
    samplePolylinePose(line1, cols1, 0.75, pos, dir, color);
    assert.ok(Math.abs(pos.x - 1) < 1e-6 && Math.abs(pos.y - 0.5) < 1e-6);
    assert.ok(Math.abs(dir.x) < 1e-6 && Math.abs(dir.y - 1) < 1e-6 && Math.abs(dir.length() - 1) < 1e-6);
    assert.ok(Math.abs(color.r - 0.75) < 1e-6 && Math.abs(color.g - 0.25) < 1e-6);
  });
});
