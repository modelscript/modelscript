// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as THREE from "three";
import {
  ensureGeometryBrushedUvs,
  isPsseComponent,
  resolvePsseGridMaterial,
  resolveSiliconStudioPalette,
  synthesizeStudioSoftboxHdrTexture,
} from "../src/HeroCadMaterials";

describe("@modelscript/cad-viewer HeroCadMaterials", () => {
  it("assigns consistent triplanar box UVs across all 6 faces of a BoxGeometry(2, 2, 2)", () => {
    const geo = new THREE.BoxGeometry(2, 2, 2);
    geo.deleteAttribute("uv");

    ensureGeometryBrushedUvs(geo);

    const pos = geo.getAttribute("position");
    const norm = geo.getAttribute("normal");
    const uv = geo.getAttribute("uv");
    assert.ok(pos, "Expected position attribute");
    assert.ok(norm, "Expected normal attribute");
    assert.ok(uv, "Expected generated uv attribute");
    assert.equal(uv.count, pos.count);

    // Group vertices by dominant signed face normal (±X, ±Y, ±Z)
    const faceBuckets = new Map<string, Array<{ x: number; y: number; z: number; u: number; v: number }>>();
    for (let i = 0; i < uv.count; i++) {
      const u = uv.getX(i);
      const v = uv.getY(i);
      assert.ok(Number.isFinite(u) && Number.isFinite(v), `UV at vertex ${i} must be finite, got (${u}, ${v})`);

      const nx = Math.round(norm.getX(i));
      const ny = Math.round(norm.getY(i));
      const nz = Math.round(norm.getZ(i));
      const key = `${nx},${ny},${nz}`;
      const bucket = faceBuckets.get(key) ?? [];
      bucket.push({ x: pos.getX(i), y: pos.getY(i), z: pos.getZ(i), u, v });
      faceBuckets.set(key, bucket);
    }

    const expectedFaces = ["1,0,0", "-1,0,0", "0,1,0", "0,-1,0", "0,0,1", "0,0,-1"];
    assert.equal(faceBuckets.size, 6, "BoxGeometry should have 6 distinct face normal buckets");

    const scale = 0.65;
    const expectedSpan = 2 * scale;
    for (const faceKey of expectedFaces) {
      const verts = faceBuckets.get(faceKey);
      assert.ok(verts && verts.length === 4, `Face ${faceKey} should have 4 vertices`);

      let minU = Infinity;
      let maxU = -Infinity;
      let minV = Infinity;
      let maxV = -Infinity;

      for (const vert of verts) {
        if (vert.u < minU) minU = vert.u;
        if (vert.u > maxU) maxU = vert.u;
        if (vert.v < minV) minV = vert.v;
        if (vert.v > maxV) maxV = vert.v;

        if (faceKey === "1,0,0" || faceKey === "-1,0,0") {
          assert.ok(Math.abs(vert.u - vert.z * scale) < 1e-6);
          assert.ok(Math.abs(vert.v - vert.y * scale) < 1e-6);
        } else if (faceKey === "0,1,0" || faceKey === "0,-1,0") {
          assert.ok(Math.abs(vert.u - vert.x * scale) < 1e-6);
          assert.ok(Math.abs(vert.v - vert.z * scale) < 1e-6);
        } else {
          assert.ok(Math.abs(vert.u - vert.x * scale) < 1e-6);
          assert.ok(Math.abs(vert.v - vert.y * scale) < 1e-6);
        }
      }

      const uSpan = maxU - minU;
      const vSpan = maxV - minV;
      assert.ok(uSpan > 0 && vSpan > 0, `Face ${faceKey} UVs must be non-degenerate`);
      assert.ok(
        Math.abs(uSpan - expectedSpan) < 1e-5 && Math.abs(vSpan - expectedSpan) < 1e-5,
        `Face ${faceKey} UV span (${uSpan}, ${vSpan}) must match uniform scale ${expectedSpan}`,
      );
    }

    geo.dispose();
  });

  it("computes vertex normals when missing and preserves pre-existing UVs", () => {
    const geoNoNorm = new THREE.BoxGeometry(2, 2, 2).toNonIndexed();
    geoNoNorm.deleteAttribute("uv");
    geoNoNorm.deleteAttribute("normal");

    ensureGeometryBrushedUvs(geoNoNorm);

    const computedNorm = geoNoNorm.getAttribute("normal");
    const uv = geoNoNorm.getAttribute("uv");
    assert.ok(computedNorm, "Expected vertex normals to be computed when missing");
    assert.ok(uv && uv.count === geoNoNorm.getAttribute("position").count);
    for (let i = 0; i < uv.count; i++) {
      assert.ok(Number.isFinite(uv.getX(i)) && Number.isFinite(uv.getY(i)));
    }
    geoNoNorm.dispose();

    const geoWithUv = new THREE.BoxGeometry(2, 2, 2);
    const sentinel = new Float32Array(geoWithUv.getAttribute("uv").array);
    ensureGeometryBrushedUvs(geoWithUv);
    assert.deepEqual(new Float32Array(geoWithUv.getAttribute("uv").array), sentinel);
    geoWithUv.dispose();
  });

  it("returns light studio backgrounds/stages in light mode and dark ones in dark mode for both Silicon IC and PCB scenes", () => {
    const luminance = (hex: string) => {
      const c = new THREE.Color(hex);
      return 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b;
    };

    const siliconLight = resolveSiliconStudioPalette(false, false);
    const siliconDark = resolveSiliconStudioPalette(true, false);
    assert.ok(
      luminance(siliconLight.backgroundHex) > 0.7,
      `Expected bright silicon light bg, got ${siliconLight.backgroundHex}`,
    );
    assert.ok(
      luminance(siliconLight.stageHex) > 0.65,
      `Expected bright silicon light stage, got ${siliconLight.stageHex}`,
    );
    assert.ok(
      luminance(siliconDark.backgroundHex) < 0.05,
      `Expected dark silicon dark bg, got ${siliconDark.backgroundHex}`,
    );
    assert.ok(luminance(siliconDark.stageHex) < 0.05, `Expected dark silicon dark stage, got ${siliconDark.stageHex}`);

    const pcbLight = resolveSiliconStudioPalette(false, true);
    const pcbDark = resolveSiliconStudioPalette(true, true);
    assert.ok(luminance(pcbLight.backgroundHex) > 0.55, `Expected bright PCB light bg, got ${pcbLight.backgroundHex}`);
    assert.ok(luminance(pcbLight.stageHex) > 0.6, `Expected bright PCB light stage, got ${pcbLight.stageHex}`);
    assert.ok(luminance(pcbDark.backgroundHex) < 0.1, `Expected dark PCB dark bg, got ${pcbDark.backgroundHex}`);
  });

  it("synthesizes an equirectangular HDR studio softbox texture with high-dynamic-range peaks and negative-fill bands", () => {
    const tex = synthesizeStudioSoftboxHdrTexture(128, 64);

    assert.equal(tex.type, THREE.FloatType);
    assert.equal(tex.format, THREE.RGBAFormat);
    assert.equal(tex.mapping, THREE.EquirectangularReflectionMapping);
    assert.equal(tex.image.width, 128);
    assert.equal(tex.image.height, 64);

    const data = tex.image.data as Float32Array;
    assert.equal(data.length, 128 * 64 * 4);

    let maxLum = -Infinity;
    let minLum = Infinity;
    for (let i = 0; i < data.length; i += 4) {
      const r = data[i]!;
      const g = data[i + 1]!;
      const b = data[i + 2]!;
      const a = data[i + 3]!;
      assert.ok(Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b) && a === 1);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      if (lum > maxLum) maxLum = lum;
      if (lum < minLum) minLum = lum;
    }

    assert.ok(maxLum > 4.0, `Expected HDR softbox peak luminance > 4.0, got ${maxLum}`);
    assert.ok(minLum < 0.25, `Expected negative-fill luminance < 0.25, got ${minLum}`);

    tex.dispose();
  });

  it("identifies psse:// grid components and resolves emissive/translucent materials", () => {
    assert.equal(isPsseComponent({ name: "GridTerrain", cad: { uri: "psse://grid3d" } }), true);
    assert.equal(isPsseComponent({ name: "Bracket", cad: { uri: "modelica://Bracket" } }), false);

    const terrainMat = resolvePsseGridMaterial("GridTerrain", "terrain", [1, 1, 1, 0.96], true);
    assert.equal(terrainMat.color, "#ffffff");
    assert.equal(terrainMat.isOverlay, true);
    assert.equal(terrainMat.doubleSide, true);

    const lineMat = resolvePsseGridMaterial("Line_101_102_1", "catenary", [0.9, 0.22, 0.21, 1], true);
    assert.ok(lineMat.emissiveIntensity >= 0.5, "Energized lines should glow in dark mode");
    assert.equal(lineMat.opacity, 1.0);

    const voltMat = resolvePsseGridMaterial("Voltage_101_HUB", "cylinder", [0.06, 0.73, 0.51, 1], true);
    assert.ok(voltMat.opacity < 0.8, "Voltage gauge columns should be translucent");
    assert.equal(voltMat.isOverlay, true);

    const towerMat = resolvePsseGridMaterial("Tower_101_102_1", "lattice_tower", [0.96, 0.98, 1, 1], true);
    assert.equal(towerMat.color, "#ffffff");
    assert.ok(towerMat.metalness >= 0.5, "Lattice towers should use metallic galvanized PBR shading");
    assert.ok(towerMat.roughness > 0.2 && towerMat.roughness < 0.6);
    assert.equal(towerMat.opacity, 1.0);
  });
});
