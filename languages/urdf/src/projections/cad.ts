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
      } else if (geom.type === "mesh") {
        dimensions = geom.scale ? { ...geom.scale } : { x: 1, y: 1, z: 1 };
      }

      const resolvedColor =
        vis.material?.color ?? (vis.material?.name ? robot.materials.get(vis.material.name)?.color : undefined);

      shapes.push({
        linkName: link.name,
        type: geom.type,
        origin,
        rotation,
        dimensions,
        ...(geom.type === "mesh" && geom.filename ? { meshFilename: geom.filename } : {}),
        color: resolvedColor,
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

export interface UrdfCameraTourStop {
  id: string;
  label: string;
  subtitle?: string | undefined;
  position: [number, number, number];
  target: [number, number, number];
  durationSec: number;
  holdSec?: number | undefined;
  highlightComponent?: string | undefined;
}

export interface UrdfCameraTour {
  id: string;
  title: string;
  sourceFormat?: string | undefined;
  stops: UrdfCameraTourStop[];
  loop?: boolean | undefined;
}

/**
 * Generates a kinematic-chain 3D camera flythrough tour walking from root base links
 * through actuated joints (`revolute`, `continuous`, `prismatic`) out to the end-effector.
 */
export function urdfToCameraTour(robot: UrdfRobot): UrdfCameraTour | null {
  if (robot.links.size === 0) return null;

  const poses = computeForwardKinematics(robot);
  const childLinks = new Set<string>();
  const childrenByParent = new Map<string, Array<{ childLink: string; jointName: string; jointType: string }>>();
  for (const joint of robot.joints.values()) {
    childLinks.add(joint.childLink);
    let list = childrenByParent.get(joint.parentLink);
    if (!list) {
      list = [];
      childrenByParent.set(joint.parentLink, list);
    }
    list.push({ childLink: joint.childLink, jointName: joint.name, jointType: joint.type });
  }

  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const link of robot.links.values()) {
    const p = poses.get(link.name)?.position ?? [0, 0, 0];
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[2] < minZ) minZ = p[2];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
    if (p[2] > maxZ) maxZ = p[2];
  }
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const radius = Math.max(0.5, Math.hypot(maxX - minX, maxY - minY, maxZ - minZ) * 0.5);

  // BFS traversal along the kinematic tree
  interface ChainNode {
    linkName: string;
    jointName?: string | undefined;
    jointType?: string | undefined;
    position: [number, number, number];
    isRoot: boolean;
    isLeaf: boolean;
    depth: number;
  }

  const rootNames = Array.from(robot.links.keys()).filter((name) => !childLinks.has(name));
  const seeds = rootNames.length > 0 ? rootNames : [Array.from(robot.links.keys())[0]!];
  const visited = new Set<string>();
  const chain: ChainNode[] = [];
  const queue: Array<{ linkName: string; jointName?: string; jointType?: string; isRoot: boolean; depth: number }> =
    seeds.map((name) => ({ linkName: name, isRoot: true, depth: 0 }));

  while (queue.length > 0) {
    const curr = queue.shift()!;
    if (visited.has(curr.linkName)) continue;
    visited.add(curr.linkName);
    const p = poses.get(curr.linkName)?.position ?? [0, 0, 0];
    const outgoing = childrenByParent.get(curr.linkName) ?? [];
    chain.push({
      linkName: curr.linkName,
      jointName: curr.jointName,
      jointType: curr.jointType,
      position: [p[0], p[1], p[2]],
      isRoot: curr.isRoot,
      isLeaf: outgoing.length === 0,
      depth: curr.depth,
    });
    for (const edge of outgoing) {
      if (!visited.has(edge.childLink)) {
        queue.push({
          linkName: edge.childLink,
          jointName: edge.jointName,
          jointType: edge.jointType,
          isRoot: false,
          depth: curr.depth + 1,
        });
      }
    }
  }

  const stops: UrdfCameraTourStop[] = [
    {
      id: "urdf-overview",
      label: `Robot: ${robot.name}`,
      subtitle: `${robot.links.size} links · ${robot.joints.size} joints`,
      position: [cx + radius * 1.45, cy + radius * 0.95, cz + radius * 1.45],
      target: [cx, cy, cz],
      durationSec: 2.3,
      holdSec: 1.2,
    },
  ];

  const rootNode = chain.find((n) => n.isRoot) ?? chain[0];
  const actuated = chain.filter((n) => !n.isRoot && n.jointType && n.jointType !== "fixed");
  const leaves = chain.filter((n) => n.isLeaf && n.linkName !== rootNode?.linkName).sort((a, b) => b.depth - a.depth);
  const endEffector = leaves[0] ?? (chain.length > 1 ? chain[chain.length - 1] : undefined);

  const chainStops: ChainNode[] = [];
  if (rootNode) chainStops.push(rootNode);
  if (actuated.length > 0) {
    chainStops.push(actuated[0]!);
    if (actuated.length > 1) {
      const midIdx = Math.floor(actuated.length / 2);
      const mid = actuated[midIdx]!;
      if (mid.linkName !== actuated[0]!.linkName) chainStops.push(mid);
    }
  }
  if (endEffector && !chainStops.some((n) => n.linkName === endEffector.linkName)) {
    chainStops.push(endEffector);
  }

  const anglesDeg = [28, -44, 124, -138];
  const localDist = Math.max(0.45, radius * 0.62);
  const localElev = Math.max(0.25, radius * 0.36);

  chainStops.forEach((node, idx) => {
    const theta = ((anglesDeg[idx % anglesDeg.length] ?? 32) * Math.PI) / 180;
    const isEnd = endEffector && node.linkName === endEffector.linkName && !node.isRoot;
    const label = node.isRoot
      ? `Base: ${node.linkName}`
      : isEnd
        ? `End-Effector: ${node.linkName}`
        : `Joint: ${node.jointName ?? node.linkName}`;
    const subtitle = node.isRoot ? "Kinematic root link" : `${node.jointType ?? "joint"} → ${node.linkName}`;

    stops.push({
      id: `urdf-chain-${idx}-${node.linkName}`,
      label,
      subtitle,
      position: [
        node.position[0] + Math.cos(theta) * localDist,
        node.position[1] + localElev,
        node.position[2] + Math.sin(theta) * localDist,
      ],
      target: node.position,
      durationSec: 2.2,
      holdSec: 1.1,
      highlightComponent: node.linkName,
    });
  });

  if (chainStops.length > 0) {
    stops.push({
      id: "urdf-reverse-orbit",
      label: `Reverse Orbit: ${robot.name}`,
      subtitle: "Full kinematic chain",
      position: [cx - radius * 1.38, cy + radius * 0.85, cz - radius * 1.28],
      target: [cx, cy, cz],
      durationSec: 2.4,
      holdSec: 1.0,
    });
  }

  return {
    id: `urdf:${robot.name}:${robot.links.size}:${robot.joints.size}`,
    title: `${robot.name} Kinematic Flythrough`,
    sourceFormat: "urdf",
    stops,
    loop: true,
  };
}
