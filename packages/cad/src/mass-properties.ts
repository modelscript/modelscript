// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Analytical Mass, Center of Mass & Inertia Tensor Integration.
 *
 * Computes exact 3D mass properties over watertight triangle meshes using
 * canonical signed-tetrahedron integration and parallel-axis shifting to the
 * center of mass, with a Modelica MultiBody.Parts.Body formatter.
 */

import type { ManifoldSurfaceMesh } from "./manifold-worker.js";
import { ManifoldWorker } from "./manifold-worker.js";
import type { AnalyticalMassProperties, Solid } from "./types.js";

/**
 * Computes exact volume, surface area, mass, center of mass, and 3x3 inertia
 * tensor (about the center of mass) for a closed triangle mesh.
 */
export function computeMeshMassProperties(
  mesh: Pick<ManifoldSurfaceMesh, "vertices" | "indices">,
  density = 1000,
): AnalyticalMassProperties {
  const { vertices, indices } = mesh;
  const triCount = Math.floor(indices.length / 3);
  if (triCount <= 0 || vertices.length < 9) {
    return {
      volume: 0,
      surfaceArea: 0,
      mass: 0,
      density,
      centerOfMass: [0, 0, 0],
      inertiaTensor: [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ],
    };
  }

  let vol6 = 0;
  let surfaceArea = 0;
  let cxSum = 0;
  let cySum = 0;
  let czSum = 0;

  // Covariance integrals int x_i x_j dV about origin
  let xxInt = 0;
  let yyInt = 0;
  let zzInt = 0;
  let xyInt = 0;
  let xzInt = 0;
  let yzInt = 0;

  for (let t = 0; t < triCount; t++) {
    const i0 = (indices[t * 3] ?? 0) * 3;
    const i1 = (indices[t * 3 + 1] ?? 0) * 3;
    const i2 = (indices[t * 3 + 2] ?? 0) * 3;

    const x0 = vertices[i0] ?? 0;
    const y0 = vertices[i0 + 1] ?? 0;
    const z0 = vertices[i0 + 2] ?? 0;
    const x1 = vertices[i1] ?? 0;
    const y1 = vertices[i1 + 1] ?? 0;
    const z1 = vertices[i1 + 2] ?? 0;
    const x2 = vertices[i2] ?? 0;
    const y2 = vertices[i2 + 1] ?? 0;
    const z2 = vertices[i2 + 2] ?? 0;

    // Area
    const ux = x1 - x0;
    const uy = y1 - y0;
    const uz = z1 - z0;
    const vx = x2 - x0;
    const vy = y2 - y0;
    const vz = z2 - z0;
    surfaceArea += 0.5 * Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx);

    // Signed 6 * tet volume
    const d6 = x0 * (y1 * z2 - y2 * z1) + y0 * (z1 * x2 - z2 * x1) + z0 * (x1 * y2 - x2 * y1);

    vol6 += d6;
    cxSum += d6 * (x0 + x1 + x2);
    cySum += d6 * (y0 + y1 + y2);
    czSum += d6 * (z0 + z1 + z2);

    // Exact covariance integral over tetrahedron (0, p0, p1, p2):
    // int x_i x_j dV = (V / 10) * [ sum_k p_k,i p_k,j + (sum_k p_k,i)(sum_k p_k,j) / 2 ] * ...
    // Standard formula: (detJ / 120) * (2*(a^2 + b^2 + c^2 + ab + ac + bc)) for diagonal,
    // (detJ / 120) * (2*ax*ay + 2*bx*by + 2*cx*cy + ax*by + ay*bx + ax*cz...):
    const sx = x0 + x1 + x2;
    const sy = y0 + y1 + y2;
    const sz = z0 + z1 + z2;

    xxInt += (d6 / 120) * (x0 * x0 + x1 * x1 + x2 * x2 + sx * sx);
    yyInt += (d6 / 120) * (y0 * y0 + y1 * y1 + y2 * y2 + sy * sy);
    zzInt += (d6 / 120) * (z0 * z0 + z1 * z1 + z2 * z2 + sz * sz);
    xyInt += (d6 / 120) * (x0 * y0 + x1 * y1 + x2 * y2 + sx * sy);
    xzInt += (d6 / 120) * (x0 * z0 + x1 * z1 + x2 * z2 + sx * sz);
    yzInt += (d6 / 120) * (y0 * z0 + y1 * z1 + y2 * z2 + sy * sz);
  }

  const sign = vol6 < 0 ? -1 : 1;
  const volume = Math.abs(vol6) / 6;
  if (volume <= 1e-12) {
    return {
      volume: 0,
      surfaceArea,
      mass: 0,
      density,
      centerOfMass: [0, 0, 0],
      inertiaTensor: [
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ],
    };
  }

  const cx = cxSum / (4 * vol6);
  const cy = cySum / (4 * vol6);
  const cz = czSum / (4 * vol6);
  const mass = volume * density;

  const covXX = sign * xxInt - volume * cx * cx;
  const covYY = sign * yyInt - volume * cy * cy;
  const covZZ = sign * zzInt - volume * cz * cz;
  const covXY = sign * xyInt - volume * cx * cy;
  const covXZ = sign * xzInt - volume * cx * cz;
  const covYZ = sign * yzInt - volume * cy * cz;

  const Ixx = density * (covYY + covZZ);
  const Iyy = density * (covXX + covZZ);
  const Izz = density * (covXX + covYY);
  const Ixy = -density * covXY;
  const Ixz = -density * covXZ;
  const Iyz = -density * covYZ;

  return {
    volume,
    surfaceArea,
    mass,
    density,
    centerOfMass: [cx, cy, cz],
    inertiaTensor: [
      [Ixx, Ixy, Ixz],
      [Ixy, Iyy, Iyz],
      [Ixz, Iyz, Izz],
    ],
  };
}

/**
 * Evaluates a CSG/B-Rep `Solid` and computes its analytical mass, center of mass,
 * and 3x3 inertia tensor.
 */
export function computeSolidMassProperties(solid: Solid, density = 1000): AnalyticalMassProperties {
  const mesh = ManifoldWorker.evaluateSolid(solid);
  return computeMeshMassProperties(mesh, density);
}

/**
 * Formats computed mass properties into a `Modelica.Mechanics.MultiBody.Parts.Body`
 * component declaration ready for Digital Thread synchronization.
 */
export function formatModelicaMultiBodyInertia(props: AnalyticalMassProperties, componentName = "body"): string {
  const fmt = (n: number) => Number(n.toPrecision(6)).toString();
  const [cmX, cmY, cmZ] = props.centerOfMass;
  const [r0, r1, r2] = props.inertiaTensor;
  return [
    `Modelica.Mechanics.MultiBody.Parts.Body ${componentName}(`,
    `  m=${fmt(props.mass)},`,
    `  r_CM={${fmt(cmX)}, ${fmt(cmY)}, ${fmt(cmZ)}},`,
    `  I_11=${fmt(r0[0])}, I_22=${fmt(r1[1])}, I_33=${fmt(r2[2])},`,
    `  I_21=${fmt(r1[0])}, I_31=${fmt(r2[0])}, I_32=${fmt(r2[1])});`,
  ].join("\n");
}
