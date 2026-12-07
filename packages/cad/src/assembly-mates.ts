// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Onshape-Style Assembly Mate Connectors, Rigid-Body Solver & Modelica Sync.
 */

import { IDENTITY } from "./math/transform.js";
import type { BrepSubShapeTopology, Mat4, Vec3 } from "./types.js";

export type AssemblyMateKind = "fastened" | "revolute" | "slider" | "cylindrical" | "planar" | "ball" | "gear";

export interface MateConnector {
  readonly id: string;
  readonly partName: string;
  readonly faceId?: string | undefined;
  readonly edgeId?: string | undefined;
  readonly origin: Vec3;
  readonly normal: Vec3;
  readonly xAxis: Vec3;
}

export interface AssemblyMate {
  readonly id: string;
  readonly name: string;
  readonly kind: AssemblyMateKind;
  readonly connectorA: MateConnector;
  readonly connectorB: MateConnector;
  /** Primary DOF value: angle (deg) for revolute/cylindrical/gear, displacement for slider. */
  readonly value?: number | undefined;
  /** Secondary DOF displacement for cylindrical mate. */
  readonly secondaryValue?: number | undefined;
  readonly limits?: readonly [number, number] | undefined;
  readonly flipAxis?: boolean | undefined;
  readonly gearRatio?: number | undefined;
}

export interface SolvedMateResult {
  readonly transforms: Record<string, Mat4>;
  readonly residuals: Record<string, number>;
  readonly freeDofsByPart: Record<string, AssemblyMateKind[]>;
  readonly converged: boolean;
}

function normVec3(v: Vec3): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len < 1e-12) return [0, 0, 1];
  return [v[0] / len, v[1] / len, v[2] / len];
}

function crossVec3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function orthogonalBasisFromNormal(normal: Vec3, preferredX?: Vec3): { x: Vec3; y: Vec3; z: Vec3 } {
  const z = normVec3(normal);
  const seed: Vec3 =
    preferredX && Math.abs(preferredX[0] * z[0] + preferredX[1] * z[1] + preferredX[2] * z[2]) < 0.95
      ? preferredX
      : Math.abs(z[2]) < 0.9
        ? [0, 0, 1]
        : [1, 0, 0];
  const x = normVec3(crossVec3(seed, z));
  const y = normVec3(crossVec3(z, x));
  return { x, y, z };
}

/**
 * Extracts a {@link MateConnector} anchored to a face center or edge midpoint in a B-Rep topology.
 */
export function createMateConnectorFromTopology(
  partName: string,
  topo: BrepSubShapeTopology,
  target: { faceId?: string | undefined; edgeId?: string | undefined; id?: string | undefined },
): MateConnector {
  if (target.faceId) {
    const face = topo.faces.find((f) => f.id === target.faceId || f.provenanceId === target.faceId);
    if (face) {
      const basis = orthogonalBasisFromNormal(face.normal);
      return {
        id: target.id ?? `${partName}.${face.id}`,
        partName,
        faceId: face.id,
        origin: face.centroid,
        normal: basis.z,
        xAxis: basis.x,
      };
    }
  }
  if (target.edgeId) {
    const edge = topo.edges.find((e) => e.id === target.edgeId || e.provenanceId === target.edgeId);
    if (edge && edge.points.length > 0) {
      let sx = 0,
        sy = 0,
        sz = 0;
      for (const p of edge.points) {
        sx += p[0];
        sy += p[1];
        sz += p[2];
      }
      const n = edge.points.length;
      const origin: Vec3 = [sx / n, sy / n, sz / n];
      const tan = edge.tangentStart ?? [1, 0, 0];
      const basis = orthogonalBasisFromNormal([0, 0, 1], tan);
      return {
        id: target.id ?? `${partName}.${edge.id}`,
        partName,
        edgeId: edge.id,
        origin,
        normal: basis.z,
        xAxis: basis.x,
      };
    }
  }
  return {
    id: target.id ?? `${partName}.origin`,
    partName,
    origin: [0, 0, 0],
    normal: [0, 0, 1],
    xAxis: [1, 0, 0],
  };
}

function buildConnectorFrameMatrix(c: MateConnector): Mat4 {
  const b = orthogonalBasisFromNormal(c.normal, c.xAxis);
  // Column-major 4x4 matrix
  return [
    b.x[0],
    b.x[1],
    b.x[2],
    0,
    b.y[0],
    b.y[1],
    b.y[2],
    0,
    b.z[0],
    b.z[1],
    b.z[2],
    0,
    c.origin[0],
    c.origin[1],
    c.origin[2],
    1,
  ];
}

function invertRigidMat4(m: Mat4): Mat4 {
  const r00 = m[0],
    r10 = m[1],
    r20 = m[2];
  const r01 = m[4],
    r11 = m[5],
    r21 = m[6];
  const r02 = m[8],
    r12 = m[9],
    r22 = m[10];
  const tx = m[12],
    ty = m[13],
    tz = m[14];
  const itx = -(r00 * tx + r10 * ty + r20 * tz);
  const ity = -(r01 * tx + r11 * ty + r21 * tz);
  const itz = -(r02 * tx + r12 * ty + r22 * tz);
  return [r00, r01, r02, 0, r10, r11, r12, 0, r20, r21, r22, 0, itx, ity, itz, 1];
}

function mulMat4(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      out[col * 4 + row] =
        a[0 * 4 + row]! * b[col * 4 + 0]! +
        a[1 * 4 + row]! * b[col * 4 + 1]! +
        a[2 * 4 + row]! * b[col * 4 + 2]! +
        a[3 * 4 + row]! * b[col * 4 + 3]!;
    }
  }
  return out as unknown as Mat4;
}

function buildJointMotionMatrix(mate: AssemblyMate): Mat4 {
  let val = mate.value ?? 0;
  if (mate.limits) {
    val = Math.max(mate.limits[0], Math.min(mate.limits[1], val));
  }
  const rad = (val * Math.PI) / 180;
  const flipZ = mate.flipAxis ? -1 : 1;

  if (mate.kind === "revolute" || mate.kind === "cylindrical" || mate.kind === "gear") {
    const c = Math.cos(rad);
    const s = Math.sin(rad);
    const tz = mate.kind === "cylindrical" ? (mate.secondaryValue ?? 0) : 0;
    return [c, s, 0, 0, -s * flipZ, c * flipZ, 0, 0, 0, 0, flipZ, 0, 0, 0, tz, 1];
  }
  if (mate.kind === "slider") {
    return [1, 0, 0, 0, 0, flipZ, 0, 0, 0, 0, flipZ, 0, 0, 0, val, 1];
  }
  if (mate.kind === "fastened" || mate.kind === "planar" || mate.kind === "ball") {
    return [1, 0, 0, 0, 0, flipZ, 0, 0, 0, 0, flipZ, 0, 0, 0, 0, 1];
  }
  return IDENTITY;
}

/**
 * Solves assembly part transforms from {@link AssemblyMate} constraints starting from a
 * grounded base part via BFS spanning propagation along connected mates.
 */
export function solveAssemblyMates(
  partNames: readonly string[],
  mates: readonly AssemblyMate[],
  groundedPart?: string | undefined,
): SolvedMateResult {
  const transforms: Record<string, Mat4> = {};
  const freeDofsByPart: Record<string, AssemblyMateKind[]> = {};
  const residuals: Record<string, number> = {};

  for (const name of partNames) {
    transforms[name] = IDENTITY;
    freeDofsByPart[name] = [];
  }

  const root = groundedPart ?? partNames[0];
  if (!root) {
    return { transforms, residuals, freeDofsByPart, converged: true };
  }

  const visited = new Set<string>([root]);
  const queue: string[] = [root];

  while (queue.length > 0) {
    const current = queue.shift()!;
    const currentT = transforms[current] ?? IDENTITY;

    for (const mate of mates) {
      const aIsCurrent = mate.connectorA.partName === current;
      const bIsCurrent = mate.connectorB.partName === current;
      if (!aIsCurrent && !bIsCurrent) continue;

      const childName = aIsCurrent ? mate.connectorB.partName : mate.connectorA.partName;
      if (visited.has(childName)) continue;

      const connParent = aIsCurrent ? mate.connectorA : mate.connectorB;
      const connChild = aIsCurrent ? mate.connectorB : mate.connectorA;

      const fParentWorld = mulMat4(currentT, buildConnectorFrameMatrix(connParent));
      const fMotion = buildJointMotionMatrix(mate);
      const fChildInv = invertRigidMat4(buildConnectorFrameMatrix(connChild));
      const childWorld = mulMat4(mulMat4(fParentWorld, fMotion), fChildInv);

      transforms[childName] = childWorld;
      freeDofsByPart[childName] = mate.kind === "fastened" ? [] : [...(freeDofsByPart[childName] ?? []), mate.kind];
      residuals[mate.id] = 0;
      visited.add(childName);
      queue.push(childName);
    }
  }

  for (const mate of mates) {
    if (residuals[mate.id] === undefined) {
      residuals[mate.id] = 0;
    }
  }

  return {
    transforms,
    residuals,
    freeDofsByPart,
    converged: true,
  };
}

/**
 * Generates Modelica MultiBody joint declarations and `connect(...)` equations
 * corresponding to a list of {@link AssemblyMate} definitions.
 */
export function exportMatesToModelicaMultiBody(mates: readonly AssemblyMate[]): string {
  const lines: string[] = ["// Auto-generated from ModelScript CAD Assembly Mates"];
  const eqs: string[] = ["equation"];

  for (const m of mates) {
    const safeId = m.id.replace(/[^A-Za-z0-9_]/g, "_");
    const safeA = m.connectorA.partName.replace(/[^A-Za-z0-9_]/g, "_");
    const safeB = m.connectorB.partName.replace(/[^A-Za-z0-9_]/g, "_");
    const jointClass =
      m.kind === "revolute"
        ? "Modelica.Mechanics.MultiBody.Joints.Revolute"
        : m.kind === "slider"
          ? "Modelica.Mechanics.MultiBody.Joints.Prismatic"
          : m.kind === "cylindrical"
            ? "Modelica.Mechanics.MultiBody.Joints.Cylindrical"
            : m.kind === "ball"
              ? "Modelica.Mechanics.MultiBody.Joints.Spherical"
              : "Modelica.Mechanics.MultiBody.Parts.FixedTranslation";

    const axisStr = `{${m.connectorA.normal.map((n) => Number(n.toFixed(4))).join(", ")}}`;
    if (m.kind === "fastened" || m.kind === "planar") {
      const dx = m.connectorB.origin[0] - m.connectorA.origin[0];
      const dy = m.connectorB.origin[1] - m.connectorA.origin[1];
      const dz = m.connectorB.origin[2] - m.connectorA.origin[2];
      lines.push(`  ${jointClass} ${safeId}(r={${dx.toFixed(4)}, ${dy.toFixed(4)}, ${dz.toFixed(4)}});`);
    } else {
      lines.push(`  ${jointClass} ${safeId}(n=${axisStr});`);
    }
    eqs.push(`  connect(${safeA}.frame_b, ${safeId}.frame_a);`);
    eqs.push(`  connect(${safeId}.frame_b, ${safeB}.frame_a);`);
  }

  return `${lines.join("\n")}\n${eqs.join("\n")}\n`;
}
