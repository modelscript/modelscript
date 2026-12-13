// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSdfKernel, type Point3Tuple, type SdfNodeId, type SdfTapeBuilder } from "../src/index.js";

function makeRng(seed = 0x12345678): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(1664525, s) + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function assertClose(actual: number, expected: number, tol = 1e-6, label = "value"): void {
  const err = Math.abs(actual - expected);
  assert.ok(err <= tol, `${label}: expected ${expected} ± ${tol}, got ${actual} (err=${err})`);
}

function centralDiffSpatial(b: SdfTapeBuilder, root: SdfNodeId, p: Point3Tuple, eps = 1e-6): [number, number, number] {
  const dx = (b.eval(root, [p[0] + eps, p[1], p[2]]) - b.eval(root, [p[0] - eps, p[1], p[2]])) / (2 * eps);
  const dy = (b.eval(root, [p[0], p[1] + eps, p[2]]) - b.eval(root, [p[0], p[1] - eps, p[2]])) / (2 * eps);
  const dz = (b.eval(root, [p[0], p[1], p[2] + eps]) - b.eval(root, [p[0], p[1], p[2] - eps])) / (2 * eps);
  return [dx, dy, dz];
}

function centralDiffParam(b: SdfTapeBuilder, root: SdfNodeId, p: Point3Tuple, paramName: string, eps = 1e-6): number {
  const orig = b.getParam(paramName);
  b.setParam(paramName, orig + eps);
  const fPlus = b.eval(root, p);
  b.setParam(paramName, orig - eps);
  const fMinus = b.eval(root, p);
  b.setParam(paramName, orig);
  return (fPlus - fMinus) / (2 * eps);
}

describe("AssemblyScript Differentiable + Interval SDF Kernel", () => {
  it("evaluates exact signed distances for primitives, transforms, CSG, smooth blends, and gyroid", async () => {
    const b = await createSdfKernel();

    const sph = b.sphere(5);
    assertClose(b.eval(sph, [5, 0, 0]), 0, 1e-12, "sphere surface");
    assertClose(b.eval(sph, [0, 0, 0]), -5, 1e-12, "sphere center");
    assertClose(b.eval(sph, [8, 0, 0]), 3, 1e-12, "sphere outside");

    const bx = b.box(10, 6, 4);
    assertClose(b.eval(bx, [5, 0, 0]), 0, 1e-12, "box face");
    assertClose(b.eval(bx, [0, 0, 0]), -2, 1e-12, "box center");
    assertClose(b.eval(bx, [8, 7, 2]), 5, 1e-12, "box corner outside (3-4-5)");

    const cyl = b.cylinder(3, 10);
    assertClose(b.eval(cyl, [3, 0, 2]), 0, 1e-12, "cylinder wall");
    assertClose(b.eval(cyl, [1, 0, 5]), 0, 1e-12, "cylinder top cap");
    assertClose(b.eval(cyl, [6, 0, 9]), 5, 1e-12, "cylinder corner outside (3-4-5)");

    const tor = b.torus(10, 2);
    assertClose(b.eval(tor, [12, 0, 0]), 0, 1e-12, "torus outer equator");
    assertClose(b.eval(tor, [10, 0, 2]), 0, 1e-12, "torus top rim");
    assertClose(b.eval(tor, [10, 0, 0]), -2, 1e-12, "torus tube center");

    const pln = b.plane(0, 0, 2, -4);
    assertClose(b.eval(pln, [3, -2, 4]), 0, 1e-12, "plane zero");
    assertClose(b.eval(pln, [0, 0, 7]), 3, 1e-12, "plane positive");

    const gyr = b.gyroid(1.0, 0.25);
    assertClose(b.eval(gyr, [0, 0, 0]), -0.25, 1e-12, "gyroid at origin");

    const movedBox = b.box(4, 2, 2, 0, b.rotateZCoords(Math.PI / 2, b.translateCoords(10, 0, 0)));
    assertClose(b.eval(movedBox, [10, 2, 0]), 0, 1e-12, "translated+rotated box boundary");
    assertClose(b.eval(movedBox, [10, 0, 0]), -1, 1e-12, "translated+rotated box center");

    const holePlate = b.subtract(b.box(20, 20, 4), b.cylinder(3, 10));
    assertClose(b.eval(holePlate, [3, 0, 0]), 0, 1e-12, "subtracted cylinder wall");
    assertClose(b.eval(holePlate, [0, 0, 0]), 3, 1e-12, "inside hole (positive outside)");

    const unionShape = b.union(b.sphere(2), b.sphere(2, 0, b.translateCoords(6, 0, 0)));
    assertClose(b.eval(unionShape, [3, 0, 0]), 1, 1e-12, "union midpoint");

    const smooth = b.smoothUnion(b.sphere(2), b.sphere(2, 0, b.translateCoords(3, 0, 0)), 1.0);
    assert.ok(b.eval(smooth, [1.5, 0, 0]) < -0.5, "smoothUnion bridges neck below hard min");

    const shelled = b.shell(b.sphere(5), 0.5);
    assertClose(b.eval(shelled, [5.5, 0, 0]), 0, 1e-12, "shell outer wall");
    assertClose(b.eval(shelled, [4.5, 0, 0]), 0, 1e-12, "shell inner wall");
    assertClose(b.eval(shelled, [5.0, 0, 0]), -0.5, 1e-12, "shell mid-wall");
  });

  it("matches central finite differences for spatial and parameter autodiff gradients", async () => {
    const b = await createSdfKernel();

    const width = b.param("width", 12);
    const height = b.param("height", 6);
    const holeR = b.param("holeR", 2.5);
    const offsetX = b.param("offsetX", 3.0);
    const angle = b.param("angle", 0.35);
    const blendK = b.param("blendK", 1.2);
    const gyrScale = b.param("gyrScale", 0.4);
    const gyrThick = b.param("gyrThick", 0.3);

    const rotCoords = b.rotateZCoords(angle, b.translateCoords(offsetX, -1.0, 0.5));
    const mainBox = b.box(width, 8, height, 101, rotCoords);
    const boss = b.cylinder(holeR, 10, 102, b.translateCoords(2.0, 1.5, 0));
    const blended = b.smoothUnion(mainBox, boss, blendK);
    const lattice = b.gyroid(gyrScale, gyrThick);
    const root = b.smoothSubtract(blended, lattice, 0.4);

    const samplePoints: Point3Tuple[] = [
      [8.2, -0.4, 2.7],
      [2.1, 2.9, 1.1],
      [-2.8, -3.6, 3.2],
      [4.5, 0.7, -2.1],
    ];

    const paramNames = ["width", "height", "holeR", "offsetX", "angle", "blendK", "gyrScale", "gyrThick"];

    for (const pt of samplePoints) {
      const ad = b.evalGrad(root, pt);
      const fdSpatial = centralDiffSpatial(b, root, pt);

      assertClose(ad.grad[0], fdSpatial[0], 1e-5, `d/dx at ${pt.join(",")}`);
      assertClose(ad.grad[1], fdSpatial[1], 1e-5, `d/dy at ${pt.join(",")}`);
      assertClose(ad.grad[2], fdSpatial[2], 1e-5, `d/dz at ${pt.join(",")}`);

      for (const name of paramNames) {
        const fdParam = centralDiffParam(b, root, pt, name);
        assertClose(ad.paramGrads[name] ?? 0, fdParam, 1e-5, `d/d(${name}) at ${pt.join(",")}`);
      }
    }
  });

  it("tracks active provenance IDs across CSG assemblies", async () => {
    const b = await createSdfKernel();

    const PROV_PLATE = 1001;
    const PROV_BORE = 2002;
    const PROV_BOSS = 3003;

    const plate = b.box(20, 20, 4, PROV_PLATE);
    const bore = b.cylinder(3, 12, PROV_BORE);
    const boss = b.sphere(3, PROV_BOSS, b.translateCoords(8, 0, 2));

    const assembly = b.union(b.subtract(plate, bore), boss);

    assert.equal(b.evalGrad(assembly, [-10.1, 0, 0]).provenanceId, PROV_PLATE);
    assert.equal(b.evalGrad(assembly, [2.9, 0, 0]).provenanceId, PROV_BORE);
    assert.equal(b.evalGrad(assembly, [8, 0, 5.1]).provenanceId, PROV_BOSS);
  });

  it("produces sound interval bounds across 300 deterministic samples", async () => {
    const b = await createSdfKernel();

    const plate = b.box(12, 10, 6, 1, b.rotateZCoords(0.4, b.translateCoords(1.5, -0.5, 0.25)));
    const cyl = b.cylinder(2.5, 10, 2, b.translateCoords(-2, 1, 0));
    const lattice = b.gyroid(0.6, 0.2);
    const root = b.intersect(b.smoothUnion(plate, cyl, 0.8), lattice);

    const boxes: Array<{
      min: Point3Tuple;
      max: Point3Tuple;
      expectedClass?: "outside" | "inside" | "ambiguous";
    }> = [
      { min: [-8, -8, -5], max: [10, 8, 5], expectedClass: "ambiguous" },
      { min: [20, 20, 20], max: [25, 25, 25], expectedClass: "outside" },
      { min: [-1, -1, -1], max: [1, 1, 1] },
      { min: [-5, -4, -3], max: [-2, -1, 0] },
      { min: [2, 1, -2], max: [6, 4, 2] },
    ];

    // Also verify an unambiguously interior box on a solid sphere/box
    const solidRoot = b.union(b.box(10, 10, 10), b.sphere(4, 0, b.translateCoords(3, 0, 0)));
    const innerIv = b.evalInterval(solidRoot, [-1, -1, -1], [1, 1, 1]);
    assert.equal(innerIv.classification, "inside");
    assert.ok(innerIv.max < 0);

    const rng = makeRng(20261213);
    let totalSamples = 0;

    for (const bx of boxes) {
      const iv = b.evalInterval(root, bx.min, bx.max);
      assert.ok(iv.min <= iv.max, `interval min <= max (${iv.min} <= ${iv.max})`);
      if (bx.expectedClass !== undefined) {
        assert.equal(iv.classification, bx.expectedClass);
      }

      for (let i = 0; i < 60; i++) {
        const px = bx.min[0] + rng() * (bx.max[0] - bx.min[0]);
        const py = bx.min[1] + rng() * (bx.max[1] - bx.min[1]);
        const pz = bx.min[2] + rng() * (bx.max[2] - bx.min[2]);
        const d = b.eval(root, [px, py, pz]);
        assert.ok(
          d >= iv.min - 1e-12 && d <= iv.max + 1e-12,
          `interval soundness violated at (${px}, ${py}, ${pz}): d=${d} not in [${iv.min}, ${iv.max}]`,
        );
        totalSamples++;
      }
    }

    assert.equal(totalSamples, 300);
  });

  it("solves bidirectional 3D surface drag via exact parameter autodiff", async () => {
    const b = await createSdfKernel();

    const width = b.param("width", 10);
    const offsetX = b.param("offsetX", 2);
    const root = b.box(width, 6, 4, 1, b.translateCoords(offsetX, 0, 0));

    // Initial +X face is at offsetX + width/2 = 2 + 5 = 7.
    assertClose(b.eval(root, [7, 0, 0]), 0, 1e-12, "initial face");

    // Case 1: Drag surface to x = 11 with offsetX locked -> width must expand from 10 to 18.
    const resLocked = b.solveSurfaceDrag(root, [11, 0, 0], {
      unlockedParams: ["width"],
      tolerance: 1e-7,
    });
    assert.equal(resLocked.converged, true);
    assert.ok(Math.abs(resLocked.residual) <= 1e-7);
    assertClose(b.getParam("width"), 18, 1e-6, "updated width");
    assertClose(b.getParam("offsetX"), 2, 1e-12, "locked offsetX");
    assertClose(b.eval(root, [11, 0, 0]), 0, 1e-6, "surface passes through dragged target");

    // Case 2: Both parameters unlocked -> drag to x = 15 converges with gradient step.
    b.setParam("width", 10);
    b.setParam("offsetX", 2);
    const resJoint = b.solveSurfaceDrag(root, [15, 0, 0], { tolerance: 1e-7 });
    assert.equal(resJoint.converged, true);
    assertClose(b.eval(root, [15, 0, 0]), 0, 1e-6, "joint drag target");
    assertClose(b.getParam("offsetX") + 0.5 * b.getParam("width"), 15, 1e-6, "right face invariant");
  });
});
