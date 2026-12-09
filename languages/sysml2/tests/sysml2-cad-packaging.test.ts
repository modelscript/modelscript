// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import {
  analyzeSysml2SpatialClashes,
  buildProceduralConeMesh,
  buildProceduralFrustumMesh,
  computeExplodedComponentPositions,
  extractSysml2CadComponents,
  extractSysml2CadScene,
  type Sysml2ProceduralMeshData,
} from "../src/cad.js";

function assertWatertightMesh(mesh: Sysml2ProceduralMeshData, label: string): void {
  const vertCount = mesh.vertices.length / 3;
  assert.ok(vertCount >= 4, `${label}: expected >= 4 vertices`);
  assert.strictEqual(mesh.normals.length, mesh.vertices.length, `${label}: normals length mismatch`);
  assert.ok(mesh.indices.length >= 12 && mesh.indices.length % 3 === 0, `${label}: invalid index count`);

  // Verify every normal is finite and unit length
  for (let i = 0; i < vertCount; i++) {
    const nx = mesh.normals[i * 3]!;
    const ny = mesh.normals[i * 3 + 1]!;
    const nz = mesh.normals[i * 3 + 2]!;
    const nLen = Math.hypot(nx, ny, nz);
    assert.ok(Math.abs(nLen - 1) < 1e-4, `${label}: non-unit normal at vertex ${i}: ${nLen}`);
  }

  // Verify directed half-edge balance by quantized vertex position (watertight manifold check)
  const keyOf = (idx: number) => {
    const x = Math.round(mesh.vertices[idx * 3]! * 1e5);
    const y = Math.round(mesh.vertices[idx * 3 + 1]! * 1e5);
    const z = Math.round(mesh.vertices[idx * 3 + 2]! * 1e5);
    return `${x},${y},${z}`;
  };

  const edgeCounts = new Map<string, number>();
  for (let t = 0; t < mesh.indices.length; t += 3) {
    const i0 = mesh.indices[t]!;
    const i1 = mesh.indices[t + 1]!;
    const i2 = mesh.indices[t + 2]!;
    assert.ok(i0 >= 0 && i0 < vertCount, `${label}: i0 out of bounds`);
    assert.ok(i1 >= 0 && i1 < vertCount, `${label}: i1 out of bounds`);
    assert.ok(i2 >= 0 && i2 < vertCount, `${label}: i2 out of bounds`);

    const k0 = keyOf(i0);
    const k1 = keyOf(i1);
    const k2 = keyOf(i2);
    assert.ok(k0 !== k1 && k1 !== k2 && k2 !== k0, `${label}: degenerate triangle`);

    for (const [a, b] of [
      [k0, k1],
      [k1, k2],
      [k2, k0],
    ] as const) {
      const ek = `${a}->${b}`;
      edgeCounts.set(ek, (edgeCounts.get(ek) ?? 0) + 1);
    }
  }

  for (const [ek, count] of edgeCounts) {
    const [a, b] = ek.split("->") as [string, string];
    const rev = `${b}->${a}`;
    assert.strictEqual(
      edgeCounts.get(rev),
      count,
      `${label}: boundary or non-manifold edge ${ek} (fwd=${count}, rev=${edgeCounts.get(rev) ?? 0})`,
    );
  }
}

function getMeshBounds(mesh: Sysml2ProceduralMeshData) {
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (let i = 0; i < mesh.vertices.length; i += 3) {
    const x = mesh.vertices[i]!;
    const y = mesh.vertices[i + 1]!;
    const z = mesh.vertices[i + 2]!;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  return { minX, minY, minZ, maxX, maxY, maxZ };
}

describe("SysML v2 3D Packaging — Procedural Sensor FOV Meshes", () => {
  it("builds watertight cone meshes with translucent alpha 0.22 and accurate bounds", () => {
    const mesh = buildProceduralConeMesh(30, 10);
    assert.ok(mesh.color);
    assert.ok(Math.abs(mesh.color[3] - 0.22) < 1e-6);
    assertWatertightMesh(mesh, "cone-30deg-10m");

    const b = getMeshBounds(mesh);
    const expectedR = 10 * Math.tan((30 * Math.PI) / 180);
    assert.ok(Math.abs(b.minZ) < 1e-6);
    assert.ok(Math.abs(b.maxZ - 10) < 1e-6);
    assert.ok(Math.abs(b.maxX - expectedR) < 1e-4);
    assert.ok(Math.abs(b.minX + expectedR) < 1e-4);
    assert.ok(Math.abs(b.maxY - expectedR) < 1e-4);
    assert.ok(Math.abs(b.minY + expectedR) < 1e-4);
  });

  it("builds watertight truncated and apex frustum meshes with translucent alpha 0.22 and accurate bounds", () => {
    const trunc = buildProceduralFrustumMesh(60, 40, 1.0, 8.0);
    assert.ok(trunc.color);
    assert.ok(Math.abs(trunc.color[3] - 0.22) < 1e-6);
    assertWatertightMesh(trunc, "frustum-truncated");

    const tb = getMeshBounds(trunc);
    const expectedHx = 8 * Math.tan((30 * Math.PI) / 180);
    const expectedHy = 8 * Math.tan((20 * Math.PI) / 180);
    assert.ok(Math.abs(tb.minZ - 1.0) < 1e-6);
    assert.ok(Math.abs(tb.maxZ - 8.0) < 1e-6);
    assert.ok(Math.abs(tb.maxX - expectedHx) < 1e-5);
    assert.ok(Math.abs(tb.maxY - expectedHy) < 1e-5);

    const pyramid = buildProceduralFrustumMesh(50, 30, 0, 5.0);
    assertWatertightMesh(pyramid, "frustum-pyramid");
    const pb = getMeshBounds(pyramid);
    assert.ok(Math.abs(pb.minZ) < 1e-6);
    assert.ok(Math.abs(pb.maxZ - 5.0) < 1e-6);
  });
});

describe("SysML v2 3D Packaging — Sensor FOV Extraction, Clashes, Envelopes & Exploded View", () => {
  it("emits translucent sensor-fov cone and frustum descriptors alongside sensor housings", () => {
    const source = `package Sensors {
  part radar {
    attribute length = 0.2 [m];
    attribute width = 0.2 [m];
    attribute height = 0.1 [m];
    attribute position = (1.0, 0.5, 0.0);
    attribute fov = 40 [deg];
    attribute range = 12 [m];
    attribute boresight = (1, 0, 0);
  }
  part camera {
    attribute length = 0.15 [m];
    attribute width = 0.1 [m];
    attribute height = 0.1 [m];
    attribute position = (0.0, 0.5, 1.0);
    attribute horizontalFov = 70 [deg];
    attribute verticalFov = 45 [deg];
    attribute minRange = 0.5 [m];
    attribute maxRange = 6.0 [m];
    attribute direction = (0, 0, 1);
  }
}`;

    const components = extractSysml2CadComponents(source);
    assert.strictEqual(components.length, 4);

    const radar = components.find((c) => c.name === "radar");
    const radarFov = components.find((c) => c.name === "radar.fov");
    const camera = components.find((c) => c.name === "camera");
    const cameraFov = components.find((c) => c.name === "camera.fov");

    assert.ok(radar && radarFov && camera && cameraFov);
    assert.strictEqual(radar.kind, "part");
    assert.strictEqual(radar.sourceLine, 2);

    assert.strictEqual(radarFov.kind, "sensor-fov");
    assert.strictEqual(radarFov.shapeType, "cone");
    assert.strictEqual(radarFov.parentComponent, "radar");
    assert.strictEqual(radarFov.parentPath, "radar");
    assert.strictEqual(radarFov.sourceLine, 2);
    assert.ok(radarFov.sensorFov);
    assert.ok(Math.abs((radarFov.sensorFov.halfAngleDeg ?? 0) - 20) < 1e-6);
    assert.strictEqual(radarFov.sensorFov.maxRange, 12);
    assert.deepStrictEqual(radarFov.sensorFov.boresight, [1, 0, 0]);
    assert.ok(radarFov.cad.rotation && Math.abs(radarFov.cad.rotation[1] - 90) < 1e-4);
    assert.ok(Math.abs((radarFov.proceduralMesh.color?.[3] ?? 0) - 0.22) < 1e-6);

    assert.strictEqual(cameraFov.kind, "sensor-fov");
    assert.strictEqual(cameraFov.shapeType, "frustum");
    assert.strictEqual(cameraFov.parentComponent, "camera");
    assert.strictEqual(cameraFov.sensorFov?.horizontalFovDeg, 70);
    assert.strictEqual(cameraFov.sensorFov?.verticalFovDeg, 45);
    assert.strictEqual(cameraFov.sensorFov?.minRange, 0.5);
    assert.strictEqual(cameraFov.sensorFov?.maxRange, 6.0);
  });

  it("detects sibling part clashes without false positives for valid nested children or sensor FOV volumes", () => {
    const source = `package DroneBay {
  part chassis {
    attribute envelope = true;
    attribute length = 4.0 [m];
    attribute width = 4.0 [m];
    attribute height = 2.0 [m];
    attribute position = (0, 1.0, 0);

    part battery {
      attribute length = 1.0 [m];
      attribute width = 1.0 [m];
      attribute height = 0.8 [m];
      attribute position = (0, 1.0, 0);
    }

    part avionics {
      attribute length = 1.0 [m];
      attribute width = 1.0 [m];
      attribute height = 0.8 [m];
      attribute position = (0.6, 1.0, 0);
    }

    part lidar {
      attribute length = 0.4 [m];
      attribute width = 0.4 [m];
      attribute height = 0.4 [m];
      attribute position = (-1.4, 1.0, 0);
      attribute fov = 60 [deg];
      attribute range = 10 [m];
      attribute boresight = (1, 0, 0);
    }
  }
}`;

    const scene = extractSysml2CadScene(source);
    const chassis = scene.components.find((c) => c.name === "chassis");
    assert.strictEqual(chassis?.kind, "envelope");

    // Only battery vs avionics should clash (0.4m overlap in X); chassis vs children and lidar.fov must be skipped
    assert.strictEqual(scene.clashes.clashes.length, 1);
    const clash = scene.clashes.clashes[0]!;
    assert.strictEqual(clash.kind, "clash");
    assert.strictEqual(clash.partA, "chassis.battery");
    assert.strictEqual(clash.partB, "chassis.avionics");
    assert.ok(Math.abs(clash.penetrationDepth - 0.4) < 1e-6);
    assert.ok(Math.abs(clash.overlapCenter[0] - 0.3) < 1e-6);
    assert.ok(Math.abs(clash.overlapExtents[0] - 0.4) < 1e-6);
    assert.ok(clash.sourceLineA !== undefined && clash.sourceLineB !== undefined);

    // All children fit inside chassis [-2, 2] x [0, 2] x [-2, 2], so zero envelope breaches
    assert.strictEqual(scene.clashes.envelopeBreaches.length, 0);
  });

  it("detects envelope breaches when a nested child protrudes outside its owning parent container", () => {
    const source = `package Pod {
  part hull {
    attribute keepOut = true;
    attribute length = 2.0 [m];
    attribute width = 2.0 [m];
    attribute height = 1.0 [m];
    attribute position = (0, 0.5, 0);

    part radiator {
      attribute length = 1.0 [m];
      attribute width = 0.5 [m];
      attribute height = 0.5 [m];
      attribute position = (1.2, 0.5, 0);
    }
  }
}`;

    const scene = extractSysml2CadScene(source);
    assert.strictEqual(scene.clashes.clashes.length, 0);
    assert.strictEqual(scene.clashes.envelopeBreaches.length, 1);

    const breach = scene.clashes.envelopeBreaches[0]!;
    assert.strictEqual(breach.kind, "envelope-breach");
    assert.strictEqual(breach.childPart, "hull.radiator");
    assert.strictEqual(breach.parentPart, "hull");
    assert.strictEqual(breach.breachAxis, "x");
    // hull X max = 1.0; radiator X max = 1.2 + 0.5 = 1.7 -> excess = 0.7
    assert.ok(Math.abs(breach.excessDistance - 0.7) < 1e-6);
    assert.deepStrictEqual(breach.childCenter, [1.2, 0.5, 0]);
    assert.deepStrictEqual(breach.childExtents, [1.0, 0.5, 0.5]);
    assert.ok(breach.sourceLineChild !== undefined && breach.sourceLineParent !== undefined);
  });

  it("supports minClearance checks for near-adjacent parts", () => {
    const source = `package TightPack {
  part a {
    attribute length = 1.0; attribute width = 1.0; attribute height = 1.0;
    attribute position = (0, 0.5, 0);
  }
  part b {
    attribute length = 1.0; attribute width = 1.0; attribute height = 1.0;
    attribute position = (1.05, 0.5, 0);
  }
}`;
    const comps = extractSysml2CadComponents(source);
    assert.strictEqual(analyzeSysml2SpatialClashes(comps).clashes.length, 0);
    const withClearance = analyzeSysml2SpatialClashes(comps, { minClearance: 0.1 });
    assert.strictEqual(withClearance.clashes.length, 1);
    assert.ok(Math.abs(withClearance.clashes[0]!.penetrationDepth - 0.05) < 1e-6);
  });

  it("computes deterministic monotonic exploded positions without mutating input components", () => {
    const source = `package Assembly {
  part left {
    attribute length = 1; attribute width = 1; attribute height = 1;
    attribute position = (-2, 0, 0);
  }
  part right {
    attribute length = 1; attribute width = 1; attribute height = 1;
    attribute position = (2, 0, 0);
    attribute fov = 50;
    attribute range = 4;
  }
}`;
    const comps = extractSysml2CadComponents(source);
    const snapshot = JSON.stringify(comps.map((c) => c.cad.position));

    const atZero = computeExplodedComponentPositions(comps, 0);
    const atHalf = computeExplodedComponentPositions(comps, 0.5);
    const atHalfRepeat = computeExplodedComponentPositions(comps, 0.5);
    const atOne = computeExplodedComponentPositions(comps, 1.0);

    // Original array must remain unmutated
    assert.strictEqual(JSON.stringify(comps.map((c) => c.cad.position)), snapshot);
    // factor = 0 preserves original positions
    assert.deepStrictEqual(
      atZero.map((c) => c.cad.position),
      comps.map((c) => c.cad.position),
    );
    // Deterministic
    assert.deepStrictEqual(
      atHalf.map((c) => c.cad.position),
      atHalfRepeat.map((c) => c.cad.position),
    );

    // Monotonic separation between left and right
    const dist = (arr: typeof comps) => {
      const l = arr.find((c) => c.name === "left")!.cad.position!;
      const r = arr.find((c) => c.name === "right")!.cad.position!;
      return Math.hypot(r[0] - l[0], r[1] - l[1], r[2] - l[2]);
    };
    assert.ok(dist(atZero) < dist(atHalf));
    assert.ok(dist(atHalf) < dist(atOne));

    // FOV child stays attached to its owning sensor housing at every explode factor
    const rightOne = atOne.find((c) => c.name === "right")!;
    const fovOne = atOne.find((c) => c.name === "right.fov")!;
    assert.deepStrictEqual(fovOne.cad.position, rightOne.cad.position);
  });
});
