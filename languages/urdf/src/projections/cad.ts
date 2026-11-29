// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/urdf — Projection from URDF Visual/Collision Models to CAD Shapes.
 */

import { computeForwardKinematics } from "../kinematics/featherstone.js";
import type { UrdfGeometryType, UrdfRobot, Vector3D } from "../types.js";

export interface CadBoundingShape {
  linkName: string;
  type: UrdfGeometryType;
  origin: Vector3D;
  rotation: Vector3D;
  dimensions: Vector3D;
  meshFilename?: string | undefined;
  color?: { r: number; g: number; b: number; a: number } | undefined;
}

type Rot9 = [number, number, number, number, number, number, number, number, number];

function rpyToRot9(rpy: Vector3D): Rot9 {
  const cr = Math.cos(rpy.x);
  const sr = Math.sin(rpy.x);
  const cp = Math.cos(rpy.y);
  const sp = Math.sin(rpy.y);
  const cy = Math.cos(rpy.z);
  const sy = Math.sin(rpy.z);
  return [
    cy * cp,
    cy * sp * sr - sy * cr,
    cy * sp * cr + sy * sr,
    sy * cp,
    sy * sp * sr + cy * cr,
    sy * sp * cr - cy * sr,
    -sp,
    cp * sr,
    cp * cr,
  ];
}

function mulRot9(a: Rot9, b: Rot9): Rot9 {
  return [
    a[0] * b[0] + a[1] * b[3] + a[2] * b[6],
    a[0] * b[1] + a[1] * b[4] + a[2] * b[7],
    a[0] * b[2] + a[1] * b[5] + a[2] * b[8],
    a[3] * b[0] + a[4] * b[3] + a[5] * b[6],
    a[3] * b[1] + a[4] * b[4] + a[5] * b[7],
    a[3] * b[2] + a[4] * b[5] + a[5] * b[8],
    a[6] * b[0] + a[7] * b[3] + a[8] * b[6],
    a[6] * b[1] + a[7] * b[4] + a[8] * b[7],
    a[6] * b[2] + a[7] * b[5] + a[8] * b[8],
  ];
}

function mulRotVec(r: Rot9, v: Vector3D): Vector3D {
  return {
    x: r[0] * v.x + r[1] * v.y + r[2] * v.z,
    y: r[3] * v.x + r[4] * v.y + r[5] * v.z,
    z: r[6] * v.x + r[7] * v.y + r[8] * v.z,
  };
}

function rot9ToEulerXyz(r: Rot9): Vector3D {
  const sy = Math.max(-1, Math.min(1, r[2]));
  const y = Math.asin(sy);
  let x = 0;
  let z = 0;
  if (Math.abs(sy) < 0.999999) {
    x = Math.atan2(-r[5], r[8]);
    z = Math.atan2(-r[1], r[0]);
  } else {
    x = Math.atan2(r[7], r[4]);
    z = 0;
  }
  return { x, y, z };
}

/**
 * Extracts 3D CAD visualization shapes for each link in the URDF robot,
 * composing link forward kinematics with each visual's local origin and RPY.
 */
export function urdfToCadShapes(robot: UrdfRobot): CadBoundingShape[] {
  const shapes: CadBoundingShape[] = [];
  const poses = computeForwardKinematics(robot);

  for (const link of robot.links.values()) {
    const linkPose = poses.get(link.name);
    const linkPos: Vector3D = linkPose
      ? { x: linkPose.position[0], y: linkPose.position[1], z: linkPose.position[2] }
      : { x: 0, y: 0, z: 0 };
    const linkRot: Rot9 = linkPose ? linkPose.rotation : [1, 0, 0, 0, 1, 0, 0, 0, 1];

    for (const vis of link.visuals) {
      const localPos: Vector3D = vis.origin ? { ...vis.origin.xyz } : { x: 0, y: 0, z: 0 };
      const localRpy: Vector3D = vis.origin?.rpy ? { ...vis.origin.rpy } : { x: 0, y: 0, z: 0 };
      const rotatedOffset = mulRotVec(linkRot, localPos);
      const origin: Vector3D = {
        x: linkPos.x + rotatedOffset.x,
        y: linkPos.y + rotatedOffset.y,
        z: linkPos.z + rotatedOffset.z,
      };
      const worldRot = mulRot9(linkRot, rpyToRot9(localRpy));
      const rotation = rot9ToEulerXyz(worldRot);
      const geom = vis.geometry;

      let dimensions: Vector3D = { x: 0.1, y: 0.1, z: 0.1 };
      if (geom.type === "box" && geom.size) {
        dimensions = { ...geom.size };
      } else if (geom.type === "cylinder") {
        const r = geom.radius ?? 0.05;
        const l = geom.length ?? 0.1;
        dimensions = { x: 2 * r, y: 2 * r, z: l };
      } else if (geom.type === "sphere") {
        const r = geom.radius ?? 0.05;
        dimensions = { x: 2 * r, y: 2 * r, z: 2 * r };
      } else if (geom.type === "mesh" && geom.scale) {
        dimensions = { ...geom.scale };
      }

      shapes.push({
        linkName: link.name,
        type: geom.type,
        origin,
        rotation,
        dimensions,
        ...(geom.type === "mesh" && geom.filename ? { meshFilename: geom.filename } : {}),
        color: vis.material?.color,
      });
    }
  }

  // Fallback for skeletal URDF files whose <link> tags omit <visual><geometry>:
  // synthesize articulated link-bone proxies from the kinematic tree so 3D viewports
  // and interactive FK joint sliders still render a movable robot arm.
  if (shapes.length === 0 && robot.links.size > 0) {
    let idx = 0;
    for (const link of robot.links.values()) {
      const linkPose = poses.get(link.name);
      const linkPos: Vector3D = linkPose
        ? { x: linkPose.position[0], y: linkPose.position[1], z: linkPose.position[2] }
        : { x: 0, y: 0, z: 0 };
      const linkRot: Rot9 = linkPose ? linkPose.rotation : [1, 0, 0, 0, 1, 0, 0, 0, 1];
      const rotation = rot9ToEulerXyz(linkRot);

      const childJoints = Array.from(robot.joints.values()).filter((j) => j.parentLink === link.name);
      const maxSpan = childJoints.reduce((best, j) => {
        const xyz = j.origin?.xyz ?? { x: 0, y: 0, z: 0 };
        return Math.max(best, Math.hypot(xyz.x, xyz.y, xyz.z));
      }, 0);
      const isRoot = idx === 0;
      const len = maxSpan > 0.02 ? maxSpan : 0.22;
      const palette: Array<{ r: number; g: number; b: number; a: number }> = [
        { r: 0.28, g: 0.34, b: 0.44, a: 1 },
        { r: 0.14, g: 0.68, b: 0.85, a: 1 },
        { r: 0.22, g: 0.78, b: 0.58, a: 1 },
        { r: 0.96, g: 0.62, b: 0.22, a: 1 },
      ];
      shapes.push({
        linkName: link.name,
        type: isRoot ? "cylinder" : "box",
        origin: {
          x: linkPos.x,
          y: linkPos.y,
          z: linkPos.z + (isRoot ? 0.06 : len * 0.35),
        },
        rotation,
        dimensions: isRoot ? { x: 0.26, y: 0.26, z: 0.12 } : { x: 0.08, y: 0.08, z: len * 0.7 },
        color: palette[idx % palette.length],
      });
      idx++;
    }
  }

  return shapes;
}
