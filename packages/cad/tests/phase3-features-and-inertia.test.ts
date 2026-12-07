// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import {
  box,
  circularPattern,
  computeMeshVolume,
  computeSolidMassProperties,
  formatModelicaMultiBodyInertia,
  linearPattern,
  loft,
  ManifoldWorker,
  SolidKind,
  sweep,
} from "../src/index.js";

console.log("=== Testing Phase 3: Sweep, Loft, Patterns & Analytical Mass/Inertia ===");

{
  // 1. Sweep square 2x2 profile along 10-unit Z path -> volume = 40
  const sq: [number, number][] = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ];
  const sw = sweep(sq, [
    [0, 0, 0],
    [0, 0, 5],
    [0, 0, 10],
  ]);
  assert.strictEqual(sw.kind, SolidKind.Sweep);
  const swMesh = ManifoldWorker.evaluateSolid(sw);
  const swVol = computeMeshVolume(swMesh);
  assert(Math.abs(swVol - 40) < 0.5, `Expected sweep volume ~40, got ${swVol}`);

  // 2. Loft square frustum: 4x4 at z=0 to 2x2 at z=6 -> V = (6/3)*(16 + 4 + sqrt(16*4)) = 56
  const lf = loft([
    {
      z: 0,
      polygon: [
        [-2, -2],
        [2, -2],
        [2, 2],
        [-2, 2],
      ],
    },
    {
      z: 6,
      polygon: [
        [-1, -1],
        [1, -1],
        [1, 1],
        [-1, 1],
      ],
    },
  ]);
  assert.strictEqual(lf.kind, SolidKind.Loft);
  const lfMesh = ManifoldWorker.evaluateSolid(lf);
  const lfVol = computeMeshVolume(lfMesh);
  assert(Math.abs(lfVol - 56) < 0.5, `Expected frustum loft volume ~56, got ${lfVol}`);

  // 3. Linear Pattern (4 non-overlapping 2x2x2 boxes -> total volume = 32)
  const unitBox = box({ width: 2, height: 2, depth: 2 });
  const lp = linearPattern(unitBox, [1, 0, 0], 5, 4);
  assert.strictEqual(lp.kind, SolidKind.LinearPattern);
  const lpMesh = ManifoldWorker.evaluateSolid(lp);
  const lpVol = computeMeshVolume(lpMesh);
  assert(Math.abs(lpVol - 32) < 0.5, `Expected linearPattern volume ~32, got ${lpVol}`);

  // 4. Circular Pattern (6 boxes around Z -> total volume = 48)
  const cp = circularPattern(box({ width: 1, height: 1, depth: 1 }), [0, 0, 1], 6, 360);
  assert.strictEqual(cp.kind, SolidKind.CircularPattern);
  const cpMesh = ManifoldWorker.evaluateSolid(cp);
  const cpVol = computeMeshVolume(cpMesh);
  assert(Math.abs(cpVol - 6) < 0.25, `Expected circularPattern volume ~6, got ${cpVol}`);

  // 5. Analytical mass, center of mass, and 3x3 inertia tensor on 2x4x6 box (density=1000)
  // V = 48, m = 48000, Ixx = m*(4^2 + 6^2)/12 = 48000 * 52 / 12 = 208000
  // Iyy = m*(2^2 + 6^2)/12 = 160000, Izz = m*(2^2 + 4^2)/12 = 80000
  const props = computeSolidMassProperties(box({ width: 2, height: 4, depth: 6 }), 1000);
  assert(Math.abs(props.volume - 48) < 1e-4, `Expected volume=48, got ${props.volume}`);
  assert(Math.abs(props.mass - 48000) < 1e-1, `Expected mass=48000, got ${props.mass}`);
  assert(Math.abs(props.inertiaTensor[0][0] - 208000) < 50, `Expected Ixx=208000, got ${props.inertiaTensor[0][0]}`);
  assert(Math.abs(props.inertiaTensor[1][1] - 160000) < 50, `Expected Iyy=160000, got ${props.inertiaTensor[1][1]}`);
  assert(Math.abs(props.inertiaTensor[2][2] - 80000) < 50, `Expected Izz=80000, got ${props.inertiaTensor[2][2]}`);

  const moSnippet = formatModelicaMultiBodyInertia(props, "chassis");
  assert(moSnippet.includes("Modelica.Mechanics.MultiBody.Parts.Body chassis("));
  assert(moSnippet.includes("m=48000"));
  assert(moSnippet.includes("I_11=208000"));
}

console.log("All Phase 3 sweep, loft, pattern & inertia tests passed!");
