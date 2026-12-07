// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { extractThreeMfCadComponents, parseThreeMf, validateThreeMf, verifyMeshTopology } from "../src/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const examplePath = resolve(__dirname, "../examples/06-thoracic-cardiopulmonary-anatomy/ThoracicAnatomyTwin.3mf");

describe("High-fidelity thoracic cardiopulmonary 3MF anatomy example", () => {
  const xml = readFileSync(examplePath, "utf8");

  it("passes all ISO/ASTM 52915 & medical 3MF linter rules with zero errors", () => {
    const diags = validateThreeMf(xml, "file:///ThoracicAnatomyTwin.3mf");
    const errors = diags.filter((d) => d.severity === 1);
    assert.deepEqual(
      errors.map((e) => `${e.code}: ${e.message}`),
      [],
    );
  });

  it("contains 7 watertight outward-oriented chi = 2 2-manifold organ meshes", () => {
    const doc = parseThreeMf(xml, "file:///ThoracicAnatomyTwin.3mf");
    assert.equal(doc.objects.length, 7);

    for (const obj of doc.objects) {
      const rep = verifyMeshTopology(obj);
      assert.equal(rep.isWatertightManifold, true, `${obj.name ?? obj.id} must be watertight manifold`);
      assert.equal(rep.openBoundaryEdgeCount, 0, `${obj.name ?? obj.id} open edges`);
      assert.equal(rep.nonManifoldEdgeCount, 0, `${obj.name ?? obj.id} non-manifold edges`);
      assert.equal(rep.eulerCharacteristic, 2, `${obj.name ?? obj.id} chi must be 2`);
      assert.ok(rep.signedVolumeMm3 > 0, `${obj.name ?? obj.id} signed volume must be > 0`);
    }
  });

  it("extracts >= 8 3D CAD components with >= 800 triangles and translucent lungs", () => {
    const components = extractThreeMfCadComponents(xml);
    assert.ok(components.length >= 8, `Expected >= 8 CAD components, got ${components.length}`);

    const totalTriangles = components.reduce((sum, c) => sum + c.proceduralMesh.indices.length / 3, 0);
    assert.ok(totalTriangles >= 800, `Expected >= 800 total triangles, got ${totalTriangles}`);

    const leftLung = components.find((c) => c.name === "LeftLung_FMA7310");
    const rightLung = components.find((c) => c.name === "RightLung_FMA7309");
    assert.ok(leftLung && (leftLung.proceduralMesh.color?.[3] ?? 1) < 0.6, "LeftLung must be translucent");
    assert.ok(rightLung && (rightLung.proceduralMesh.color?.[3] ?? 1) < 0.6, "RightLung must be translucent");
  });
});
