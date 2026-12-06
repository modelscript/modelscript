// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  SIMREADY_FACTORY_ASSETS,
  computeRobot6DofPose,
  exportRichFactoryUsda,
  generateSimReadyUsdPrototype,
  type SimReadyAssetKind,
} from "../src/factory-simready-assets.js";

const ALL_ASSET_KINDS: readonly SimReadyAssetKind[] = [
  "cnc-5axis",
  "cnc-3axis",
  "lpbf-printer",
  "vacuum-furnace",
  "injection-molder",
  "stamping-press",
  "smt-reflow",
  "robot-6dof",
  "agv-amr",
  "conveyor-module",
];

test("SIMREADY_FACTORY_ASSETS catalog defines all 10 industrial asset kinds with PBR and multi-part geometry", () => {
  assert.equal(Object.keys(SIMREADY_FACTORY_ASSETS).length, 10);

  for (const kind of ALL_ASSET_KINDS) {
    const asset = SIMREADY_FACTORY_ASSETS[kind];
    assert.ok(asset, `Missing asset descriptor for ${kind}`);
    assert.equal(asset.kind, kind);
    assert.ok(asset.widthMm > 0 && asset.depthMm > 0 && asset.heightMm > 0);
    assert.equal(asset.albedoRgb.length, 3);
    assert.ok(asset.metallic >= 0 && asset.metallic <= 1);
    assert.ok(asset.roughness >= 0 && asset.roughness <= 1);

    const roles = new Set(asset.parts.map((p) => p.role));
    assert.ok(roles.has("base"), `${kind} must include a base part`);
    assert.ok(roles.has("enclosure"), `${kind} must include an enclosure part`);
    assert.ok(roles.has("status-beacon"), `${kind} must include a status-beacon part`);
    assert.ok(roles.has("safety-perimeter"), `${kind} must include a safety-perimeter part`);
    assert.ok(
      roles.has("gantry") || roles.has("spindle") || roles.has("arm-link") || roles.has("conveyor-deck"),
      `${kind} must include an active mechanical sub-component`,
    );
  }
});

test("computeRobot6DofPose solves analytical 6-DOF arm + wrist IK across pick-and-place phase", () => {
  const baseMm: readonly [number, number, number] = [5000, 3000, 0];
  const pickMm: readonly [number, number, number] = [5900, 2400, 420];
  const placeMm: readonly [number, number, number] = [5850, 3750, 520];

  const startPose = computeRobot6DofPose(baseMm, pickMm, placeMm, 0);
  assert.equal(startPose.jointAnglesDeg.length, 6);
  assert.ok(startPose.jointAnglesDeg.every((deg) => Number.isFinite(deg)));
  assert.ok(Math.abs(startPose.endEffectorMm[0] - pickMm[0]) < 0.05);
  assert.ok(Math.abs(startPose.endEffectorMm[1] - pickMm[1]) < 0.05);
  assert.ok(Math.abs(startPose.endEffectorMm[2] - pickMm[2]) < 0.05);

  const midPose = computeRobot6DofPose(baseMm, pickMm, placeMm, 0.5);
  assert.ok(midPose.jointAnglesDeg.every((deg) => Number.isFinite(deg)));
  assert.ok(
    midPose.endEffectorMm[2] > Math.max(pickMm[2], placeMm[2]) + 150,
    "Mid-transit phase should lift end-effector along clearance arc",
  );

  const endPose = computeRobot6DofPose(baseMm, pickMm, placeMm, 1);
  assert.ok(endPose.jointAnglesDeg.every((deg) => Number.isFinite(deg)));
  assert.ok(Math.abs(endPose.endEffectorMm[0] - placeMm[0]) < 0.05);
  assert.ok(Math.abs(endPose.endEffectorMm[1] - placeMm[1]) < 0.05);
  assert.ok(Math.abs(endPose.endEffectorMm[2] - placeMm[2]) < 0.05);

  // Waist J1 must rotate from negative Y offset at pick to positive Y offset at place
  assert.ok(startPose.jointAnglesDeg[0] < 0);
  assert.ok(endPose.jointAnglesDeg[0] > 0);

  // Far unreachable target must remain finite without NaN
  const clampedPose = computeRobot6DofPose(baseMm, [12000, 3000, 0], [12000, 4000, 0], 0.25);
  assert.ok(clampedPose.jointAnglesDeg.every((deg) => Number.isFinite(deg)));
  assert.ok(clampedPose.endEffectorMm.every((coord) => Number.isFinite(coord)));
});

test("generateSimReadyUsdPrototype emits multi-mesh Xform, Cube/Cylinder primitives, and UsdPreviewSurface shaders", () => {
  const usdaProto = generateSimReadyUsdPrototype("cnc-5axis", "/FactoryStage/Prototypes/Proto_cnc_5axis");

  assert.ok(usdaProto.includes('def Xform "Proto_cnc_5axis"'));
  assert.ok(usdaProto.includes('custom string modelscript:simreadyKind = "cnc-5axis"'));
  assert.ok(usdaProto.includes('def Cube "CastIronBase"'));
  assert.ok(usdaProto.includes('def Cube "MainEnclosure"'));
  assert.ok(usdaProto.includes('def Cylinder "HighSpeedSpindle"'));
  assert.ok(usdaProto.includes('def Cylinder "StatusBeacon"'));
  assert.ok(usdaProto.includes('uniform token info:id = "UsdPreviewSurface"'));
  assert.ok(usdaProto.includes('prepend apiSchemas = ["MaterialBindingAPI"]'));
  assert.ok(
    usdaProto.includes(
      "rel material:binding = </FactoryStage/Prototypes/Proto_cnc_5axis/Materials/Mat_HighSpeedSpindle>",
    ),
  );
});

test("exportRichFactoryUsda emits studio lighting, SimReady prototypes, stations, and 6-DOF robot joint timeSamples", () => {
  const usda = exportRichFactoryUsda({
    stageName: "AerospaceCell",
    fps: 30,
    durationSec: 4.0,
    stations: [
      {
        stationId: "CNC_Mill_01",
        assetKind: "cnc-5axis",
        positionMm: [4000, 3000, 0],
        rotationDegZ: 90,
      },
      {
        stationId: "Furnace_02",
        assetKind: "vacuum-furnace",
        positionMm: [11000, 3000, 0],
      },
    ],
    robots: [
      {
        robotId: "TendRobot_01",
        baseMm: [7500, 3000, 0],
        pickMm: [6700, 2600, 500],
        placeMm: [8250, 3400, 550],
        sampleCount: 5,
      },
    ],
    animatedPrims: [
      {
        primPath: "/AerospaceCell/AGV_01",
        pbrColorRgb: [0.11, 0.62, 0.74],
        metallic: 0.5,
        roughness: 0.3,
        samples: [
          { timeSec: 0, translateMm: [1000, 5500, 0] },
          { timeSec: 4, translateMm: [11000, 5500, 0] },
        ],
      },
    ],
  });

  assert.ok(usda.startsWith("#usda 1.0"));
  assert.ok(usda.includes('defaultPrim = "AerospaceCell"'));
  assert.ok(usda.includes("endTimeCode = 120"));

  // Studio Lighting (DomeLight + DistantLight)
  assert.ok(usda.includes('def DomeLight "StudioDomeLight"'));
  assert.ok(usda.includes('def DistantLight "KeyDistantLight"'));

  // SimReady Prototypes & Station References
  assert.ok(usda.includes('def Scope "Prototypes"'));
  assert.ok(usda.includes('def Xform "Proto_cnc_5axis"'));
  assert.ok(usda.includes('def Xform "Proto_vacuum_furnace"'));
  assert.ok(usda.includes('def Xform "Proto_robot_6dof"'));
  assert.ok(usda.includes('def Scope "Stations"'));
  assert.ok(usda.includes('def Xform "CNC_Mill_01"'));
  assert.ok(usda.includes("prepend references = </AerospaceCell/Prototypes/Proto_cnc_5axis>"));
  assert.ok(usda.includes("double3 xformOp:translate = (4.0, 3.0, 0.0)"));
  assert.ok(usda.includes("float3 xformOp:rotateXYZ = (0.0, 0.0, 90.0)"));

  // Articulated 6-DOF robot joint timeSamples
  for (const jointName of ["J1_Waist", "J2_Shoulder", "J3_Elbow", "J4_WristRoll", "J5_WristPitch", "J6_Flange"]) {
    assert.ok(usda.includes(`def Xform "${jointName}"`), `Missing robot joint ${jointName}`);
  }
  assert.ok(usda.includes("float3 xformOp:rotateXYZ.timeSamples = {"));
  assert.ok(usda.includes('def Xform "AGV_01"'));
});
