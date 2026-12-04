// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as THREE from "three";
import { computeFrustumFitDistance, computeOptimalCameraView } from "../src/auto-camera-framing";
import { computeSceneBounds, type CadComponent } from "../src/cad-viewer-helpers";

function makeBoxVertices(hx: number, hy: number, hz: number): number[] {
  return [-hx, -hy, -hz, hx, -hy, -hz, -hx, hy, -hz, hx, hy, -hz, -hx, -hy, hz, hx, -hy, hz, -hx, hy, hz, hx, hy, hz];
}

function projectCornersToNdc(
  corners: readonly [number, number, number][],
  position: readonly [number, number, number],
  target: readonly [number, number, number],
  width: number,
  height: number,
  fovDeg: number,
  fitInsets?: { top: number; right: number; bottom: number; left: number },
): { minX: number; maxX: number; minY: number; maxY: number } {
  const cam = new THREE.PerspectiveCamera(fovDeg, width / height, 0.001, 5000);
  if (fitInsets) {
    const offsetX = (fitInsets.right - fitInsets.left) / 2;
    const offsetY = (fitInsets.bottom - fitInsets.top) / 2;
    cam.setViewOffset(width, height, offsetX, offsetY, width, height);
  }
  cam.position.set(position[0], position[1], position[2]);
  cam.lookAt(target[0], target[1], target[2]);
  cam.updateMatrixWorld();
  cam.updateProjectionMatrix();

  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const v = new THREE.Vector3();
  for (const c of corners) {
    v.set(c[0], c[1], c[2]).project(cam);
    if (v.x < minX) minX = v.x;
    if (v.x > maxX) maxX = v.x;
    if (v.y < minY) minY = v.y;
    if (v.y > maxY) maxY = v.y;
  }
  return { minX, maxX, minY, maxY };
}

describe("@modelscript/cad-viewer auto-camera-framing", () => {
  it("applies cad.rotation (degrees) to proceduralMesh vertices in computeSceneBounds", () => {
    const armLink: CadComponent = {
      name: "upper_arm",
      cad: {
        uri: "procedural://msl/box",
        position: [0, 1, 0],
        rotation: [0, 0, 90], // 90 deg around Z turns local +X (length 2) into world +Y
      },
      proceduralMesh: {
        vertices: makeBoxVertices(2, 0.1, 0.1),
        indices: [0, 1, 2],
        normals: new Array(24).fill(0),
      },
    };

    const bounds = computeSceneBounds([armLink]);
    assert.ok(bounds.max[1] > 2.9, `expected rotated arm maxY > 2.9, got ${bounds.max[1]}`);
    assert.ok(bounds.min[1] < -0.9, `expected rotated arm minY < -0.9, got ${bounds.min[1]}`);
    assert.ok(bounds.max[0] < 0.2, `expected rotated arm maxX < 0.2, got ${bounds.max[0]}`);
  });

  it("keeps all corners of a cantilevered arm inside the visible frustum with fitInsets", () => {
    const corners: [number, number, number][] = [
      [-0.2, 0, -0.15],
      [2.6, 0, -0.15],
      [-0.2, 1.8, -0.15],
      [2.6, 1.8, -0.15],
      [-0.2, 0, 0.15],
      [2.6, 0, 0.15],
      [-0.2, 1.8, 0.15],
      [2.6, 1.8, 0.15],
    ];
    const target: [number, number, number] = [1.2, 0.9, 0];
    const dir: [number, number, number] = [0.45, 0.35, 0.82];
    const width = 1280;
    const height = 720;
    const fovDeg = 50;
    const fitInsets = { top: 64, right: 320, bottom: 80, left: 260 };

    const dist = computeFrustumFitDistance(corners, target, dir, {
      width,
      height,
      fovDeg,
      fitInsets,
      fillFraction: 0.72,
    });
    const normLen = Math.hypot(dir[0], dir[1], dir[2]);
    const pos: [number, number, number] = [
      target[0] + (dir[0] / normLen) * dist,
      target[1] + (dir[1] / normLen) * dist,
      target[2] + (dir[2] / normLen) * dist,
    ];

    const ndc = projectCornersToNdc(corners, pos, target, width, height, fovDeg, fitInsets);
    // Visible sub-rect NDC bounds under setViewOffset
    const visLeftNdc = -1 + (2 * fitInsets.left) / width;
    const visRightNdc = 1 - (2 * fitInsets.right) / width;
    const visBottomNdc = -1 + (2 * fitInsets.bottom) / height;
    const visTopNdc = 1 - (2 * fitInsets.top) / height;

    assert.ok(ndc.minX > visLeftNdc, `minX ${ndc.minX} clipped left of ${visLeftNdc}`);
    assert.ok(ndc.maxX < visRightNdc, `maxX ${ndc.maxX} clipped right of ${visRightNdc}`);
    assert.ok(ndc.minY > visBottomNdc, `minY ${ndc.minY} clipped below ${visBottomNdc}`);
    assert.ok(ndc.maxY < visTopNdc, `maxY ${ndc.maxY} clipped above ${visTopNdc}`);
  });

  it("frames a multi-link robotic arm obliquely across its working plane without clipping", () => {
    const armComponents: CadComponent[] = [
      {
        name: "base_pedestal",
        cad: { uri: "procedural://msl/cylinder", position: [0, 0.2, 0] },
        proceduralMesh: {
          vertices: makeBoxVertices(0.22, 0.2, 0.22),
          indices: [0, 1, 2],
          normals: new Array(24).fill(0),
        },
      },
      {
        name: "shoulder_joint",
        cad: { uri: "procedural://msl/cylinder", position: [0, 0.5, 0] },
        ports: [{ name: "flange_a", port: { feature: "shoulder" } }],
        proceduralMesh: {
          vertices: makeBoxVertices(0.14, 0.14, 0.14),
          indices: [0, 1, 2],
          normals: new Array(24).fill(0),
        },
      },
      {
        name: "upper_arm",
        cad: { uri: "procedural://msl/box", position: [0.45, 0.95, 0], rotation: [0, 0, -35] },
        dynamicBindings: [{ property: "rotation", index: 2, variable: "q1" }],
        proceduralMesh: {
          vertices: makeBoxVertices(0.55, 0.08, 0.08),
          indices: [0, 1, 2],
          normals: new Array(24).fill(0),
        },
      },
      {
        name: "forearm",
        cad: { uri: "procedural://msl/box", position: [1.35, 1.15, 0], rotation: [0, 0, 15] },
        dynamicBindings: [{ property: "rotation", index: 2, variable: "q2" }],
        proceduralMesh: {
          vertices: makeBoxVertices(0.5, 0.06, 0.06),
          indices: [0, 1, 2],
          normals: new Array(24).fill(0),
        },
      },
      {
        name: "gripper_tcp",
        cad: { uri: "procedural://msl/box", position: [1.95, 1.05, 0] },
        ports: [{ name: "tcp", port: { feature: "end_effector" } }],
        proceduralMesh: {
          vertices: makeBoxVertices(0.12, 0.1, 0.1),
          indices: [0, 1, 2],
          normals: new Array(24).fill(0),
        },
      },
    ];

    const bounds = computeSceneBounds(armComponents);
    const view = computeOptimalCameraView(armComponents, bounds, {
      width: 1280,
      height: 720,
      fovDeg: 50,
    });

    assert.equal(view.archetype, "articulated-planar");
    // Must not look straight down the arm's X axis (|dir.z| should be substantial compared to |dir.x|)
    assert.ok(
      Math.abs(view.direction[2]) > 0.45,
      `expected oblique cross-plane view with |dir.z| > 0.45, got ${view.direction.join(", ")}`,
    );
    assert.ok(view.direction[1] > 0.15, `expected positive elevation, got ${view.direction[1]}`);

    const allCorners: [number, number, number][] = [
      [bounds.min[0], bounds.min[1], bounds.min[2]],
      [bounds.max[0], bounds.min[1], bounds.min[2]],
      [bounds.min[0], bounds.max[1], bounds.min[2]],
      [bounds.max[0], bounds.max[1], bounds.min[2]],
      [bounds.min[0], bounds.min[1], bounds.max[2]],
      [bounds.max[0], bounds.min[1], bounds.max[2]],
      [bounds.min[0], bounds.max[1], bounds.max[2]],
      [bounds.max[0], bounds.max[1], bounds.max[2]],
    ];
    const ndc = projectCornersToNdc(allCorners, view.position, view.target, 1280, 720, 50);
    assert.ok(ndc.minX >= -0.95 && ndc.maxX <= 0.95, `arm X NDC [${ndc.minX}, ${ndc.maxX}] out of frame`);
    assert.ok(ndc.minY >= -0.95 && ndc.maxY <= 0.95, `arm Y NDC [${ndc.minY}, ${ndc.maxY}] out of frame`);
  });

  it("preserves high-angle PCB framing for pcb:// components", () => {
    const pcbComponents: CadComponent[] = [
      {
        name: "main_board",
        cad: { uri: "pcb://board", position: [0, 0, 0] },
        proceduralMesh: {
          vertices: makeBoxVertices(4, 0.08, 2.5),
          indices: [0, 1, 2],
          normals: new Array(24).fill(0),
        },
      },
    ];
    const bounds = computeSceneBounds(pcbComponents);
    const view = computeOptimalCameraView(pcbComponents, bounds, { width: 1280, height: 720, fovDeg: 50 });
    assert.equal(view.archetype, "pcb");
    assert.ok(view.direction[1] > 0.4, `expected high elevation for PCB, got ${view.direction[1]}`);
    assert.ok(view.direction[2] > 0.7, `expected front bias for PCB, got ${view.direction[2]}`);
  });

  it("deterministically chooses a front-right 3/4 view with positive Y elevation for a symmetric cube", () => {
    const cube: CadComponent[] = [
      {
        name: "unit_cube",
        cad: { uri: "procedural://msl/box", position: [0, 0, 0] },
        proceduralMesh: {
          vertices: makeBoxVertices(1, 1, 1),
          indices: [0, 1, 2],
          normals: new Array(24).fill(0),
        },
      },
    ];
    const bounds = computeSceneBounds(cube);
    const view1 = computeOptimalCameraView(cube, bounds, { width: 1280, height: 720, fovDeg: 50 });
    const view2 = computeOptimalCameraView(cube, bounds, { width: 1280, height: 720, fovDeg: 50 });

    assert.equal(view1.archetype, "compact");
    assert.deepEqual(view1, view2);
    assert.ok(view1.direction[0] > 0.2, `expected front-right X > 0.2, got ${view1.direction[0]}`);
    assert.ok(view1.direction[1] > 0.2, `expected positive Y elevation > 0.2, got ${view1.direction[1]}`);
    assert.ok(view1.direction[2] > 0.2, `expected front-right Z > 0.2, got ${view1.direction[2]}`);
  });

  it("frames a vertical articulated robot arm with comfortable bottom timeline+toolbar clearance", () => {
    const verticalArm: CadComponent[] = [
      {
        name: "baseFlange",
        cad: { uri: "modelica://ModelScript/Resources/RobotArm/BaseFlange.obj", position: [0, 0.08, 0] },
        proceduralMesh: {
          vertices: makeBoxVertices(0.28, 0.08, 0.28),
          indices: [0, 1, 2],
          normals: new Array(24).fill(0),
        },
      },
      {
        name: "upperArm",
        cad: { uri: "modelica://ModelScript/Resources/RobotArm/UpperArm.obj", position: [0, 0.95, 0] },
        dynamicBindings: [{ property: "rotation", index: 2, variable: "q1" }],
        proceduralMesh: {
          vertices: makeBoxVertices(0.16, 0.55, 0.16),
          indices: [0, 1, 2],
          normals: new Array(24).fill(0),
        },
      },
      {
        name: "gripper",
        cad: { uri: "modelica://ModelScript/Resources/RobotArm/Gripper.obj", position: [0.35, 1.95, 0] },
        dynamicBindings: [{ property: "rotation", index: 2, variable: "q2" }],
        proceduralMesh: {
          vertices: makeBoxVertices(0.12, 0.15, 0.12),
          indices: [0, 1, 2],
          normals: new Array(24).fill(0),
        },
      },
    ];

    const bounds = computeSceneBounds(verticalArm);
    const width = 1200;
    const height = 540;
    const fitInsets = { top: 48, right: 320, bottom: 134, left: 260 };
    const view = computeOptimalCameraView(verticalArm, bounds, {
      width,
      height,
      fovDeg: 50,
      fitInsets,
      fillFraction: 0.56,
    });

    const allCorners: [number, number, number][] = [
      [bounds.min[0], bounds.min[1], bounds.min[2]],
      [bounds.max[0], bounds.min[1], bounds.min[2]],
      [bounds.min[0], bounds.max[1], bounds.min[2]],
      [bounds.max[0], bounds.max[1], bounds.min[2]],
      [bounds.min[0], bounds.min[1], bounds.max[2]],
      [bounds.max[0], bounds.min[1], bounds.max[2]],
      [bounds.min[0], bounds.max[1], bounds.max[2]],
      [bounds.max[0], bounds.max[1], bounds.max[2]],
    ];
    const ndc = projectCornersToNdc(allCorners, view.position, view.target, width, height, 50, fitInsets);
    const visLeftNdc = -1 + (2 * fitInsets.left) / width;
    const visRightNdc = 1 - (2 * fitInsets.right) / width;
    const visBottomNdc = -1 + (2 * fitInsets.bottom) / height;
    const visTopNdc = 1 - (2 * fitInsets.top) / height;

    assert.ok(ndc.minX > visLeftNdc + 0.05, `minX ${ndc.minX} too close to left inset ${visLeftNdc}`);
    assert.ok(ndc.maxX < visRightNdc - 0.05, `maxX ${ndc.maxX} too close to right inset ${visRightNdc}`);
    assert.ok(ndc.minY > visBottomNdc + 0.08, `minY ${ndc.minY} too close to bottom toolbar/timeline ${visBottomNdc}`);
    assert.ok(ndc.maxY < visTopNdc - 0.08, `maxY ${ndc.maxY} too close to top inset ${visTopNdc}`);
  });
});
