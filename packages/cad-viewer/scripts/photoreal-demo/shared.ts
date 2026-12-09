// SPDX-License-Identifier: AGPL-3.0-or-later

import * as THREE from "three";

export type DemoPhysicsMode = "fea" | "cfd";
export type DemoRendererMode = "realtime" | "pathtraced";

export const DEMO_CAMERA_POS: readonly [number, number, number] = [1.28, 1.56, 2.15];
export const DEMO_CAMERA_TARGET: readonly [number, number, number] = [0.04, 0.56, -0.06];
export const DEMO_CAMERA_FOV_DEG = 33;

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Evaluates normalized FEA (thermal + von Mises stress) or CFD (conjugate wall temperature/pressure)
 * scalar field in [0, 1] at world point (x, y, z) on the main flanged tee-nozzle assembly.
 */
export function evaluateTeeNozzleScalar(x: number, y: number, z: number, mode: DemoPhysicsMode): number {
  // Keep right machined collar & far rear riser assemblies in pure bare steel
  if (x > 0.7 && y < 0.72) return 0;
  if (z < -0.52) return 0;

  const rXZ = Math.hypot(x, z);

  if (mode === "fea") {
    // 1. Top blind flange center thermal/pressure hotspot
    const domeSpot = 0.9 * Math.exp(-((x * x + z * z) / (0.28 * 0.28))) * smoothstep(1.17, 1.24, y);
    // 2. Asymmetric saddle stress/thermal concentration at nozzle-to-header tee junction
    const dx = (x - 0.08) / 0.36;
    const dy = (y - 0.22) / 0.36;
    const dz = (z - 0.44) / 0.34;
    const teeSpot = 0.96 * Math.exp(-(dx * dx + dy * dy + dz * dz));
    // 3. Secondary warm conduction band rising along nozzle cylinder
    const nx = (x - 0.06) / 0.34;
    const ny = (y - 0.74) / 0.32;
    const nz = (z - 0.28) / 0.36;
    const nozzleBand = 0.42 * Math.exp(-(nx * nx + ny * ny + nz * nz));
    // 4. Cool flange rim stress/anodized edge band
    const flangeRim = 0.24 * smoothstep(1.06, 1.15, y) * (1 - smoothstep(1.19, 1.24, y)) * smoothstep(0.44, 0.56, rXZ);

    const val = Math.max(domeSpot, teeSpot, nozzleBand, flangeRim);
    return Math.min(1, Math.max(0, val));
  }

  // CFD mode: cross-flow stagnation on leading nozzle side + horseshoe vortex wake + dome impingement
  const stagDx = (x + 0.22) / 0.34;
  const stagDy = (y - 0.48) / 0.44;
  const stagDz = (z - 0.38) / 0.32;
  const stagnation = 0.92 * Math.exp(-(stagDx * stagDx + stagDy * stagDy + stagDz * stagDz));

  const wakeDx = (x - 0.24) / 0.46;
  const wakeDy = (y - 0.18) / 0.3;
  const wakeDz = (z - 0.4) / 0.3;
  const wake = 0.84 * Math.exp(-(wakeDx * wakeDx + wakeDy * wakeDy + wakeDz * wakeDz));

  const domeCfd = 0.85 * Math.exp(-(((x - 0.05) ** 2 + (z + 0.02) ** 2) / 0.3 ** 2)) * smoothstep(1.17, 1.24, y);
  const flangeRim = 0.26 * smoothstep(1.06, 1.15, y) * (1 - smoothstep(1.19, 1.24, y)) * smoothstep(0.44, 0.56, rXZ);

  return Math.min(1, Math.max(0, Math.max(stagnation, wake, domeCfd, flangeRim)));
}

export interface StreamlineSample {
  points: THREE.Vector3[];
  scalars: number[];
}

/**
 * Generates smooth 3D cross-flow + horseshoe-vortex CFD streamlines sweeping around the flanged tee-nozzle.
 */
export function buildCfdStreamlines(): StreamlineSample[] {
  const lines: StreamlineSample[] = [];
  const configs: Array<{ y0: number; z0: number }> = [
    { y0: 0.34, z0: 0.6 },
    { y0: 0.4, z0: 0.72 },
    { y0: 0.46, z0: 0.54 },
    { y0: 0.52, z0: 0.64 },
    { y0: 0.58, z0: 0.46 },
    { y0: 0.62, z0: 0.74 },
    { y0: 0.66, z0: 0.38 },
    { y0: 0.7, z0: 0.56 },
    { y0: 0.74, z0: 0.44 },
    { y0: 0.78, z0: 0.68 },
    { y0: 0.82, z0: 0.34 },
    { y0: 0.86, z0: 0.52 },
    { y0: 0.9, z0: 0.3 },
    { y0: 0.94, z0: 0.62 },
    { y0: 0.98, z0: 0.44 },
    { y0: 1.02, z0: 0.56 },
    { y0: 1.06, z0: 0.72 },
    { y0: 1.1, z0: 0.48 },
    { y0: 1.14, z0: 0.38 },
    { y0: 1.18, z0: 0.6 },
    { y0: 1.22, z0: 0.32 },
    { y0: 1.26, z0: 0.46 },
    { y0: 1.29, z0: 0.22 },
    { y0: 1.32, z0: 0.34 },
    { y0: 1.34, z0: 0.14 },
    { y0: 1.36, z0: -0.04 },
  ];

  for (let idx = 0; idx < configs.length; idx++) {
    const { y0, z0 } = configs[idx]!;
    const pts: THREE.Vector3[] = [];
    const scalars: number[] = [];
    const steps = 38;

    for (let s = 0; s <= steps; s++) {
      const u = s / steps;
      const x = -1.28 + u * 2.56;
      // Smooth exterior clearance around nozzle (r=0.48) and flange (r=0.625) at ALL x
      const cylR = y0 > 1.0 && y0 < 1.25 ? 0.72 : y0 >= 1.25 ? 0.52 : 0.57;
      const minZ = (cylR + 0.07) * Math.exp(-0.42 * (x / cylR) * (x / cylR));
      const z = Math.max(z0, minZ) + 0.014 * Math.sin(u * Math.PI * 2.0 + idx * 0.6);

      // Keep clear above horizontal pipe (R = 0.52)
      const pipeClearY = Math.sqrt(Math.max(0, 0.57 * 0.57 - z * z)) + 0.055;
      const lift = 0.042 * Math.exp(-(x * x) / 0.55) + 0.014 * Math.sin(u * Math.PI * 2.0 + idx);
      const y = Math.max(pipeClearY, y0 + lift);

      pts.push(new THREE.Vector3(x, y, z));
      const speedNorm = Math.min(0.96, Math.max(0.18, 0.32 + 0.62 * Math.exp(-(x * x) / 0.38)));
      scalars.push(speedNorm);
    }
    lines.push({ points: pts, scalars });
  }
  return lines;
}
