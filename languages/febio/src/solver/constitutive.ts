// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/febio — Nonlinear Biological & Hyperelastic Constitutive Material Library.
 *
 * Evaluates 1st/2nd Piola-Kirchhoff (P, S) and Cauchy (sigma) stress tensors from deformation
 * gradient F for:
 *   - Compressible Neo-Hookean
 *   - Coupled Compressible Mooney-Rivlin
 *   - Ogden (isochoric-volumetric principal-stretch spectral formulation)
 *   - Holzapfel-Gasser-Ogden (HGO) anisotropic soft-tissue fiber composite
 */

import type { FebioMaterial } from "../types.js";
import { deriveConstitutiveParameters } from "./index.js";

export type Mat3 = [number, number, number, number, number, number, number, number, number];

export interface ConstitutiveStressResult {
  readonly W: number;
  readonly J: number;
  readonly P: Mat3;
  readonly S: Mat3;
  readonly sigma: Mat3;
  readonly vonMises: number;
}

export function mat3Det(A: Mat3): number {
  return A[0] * (A[4] * A[8] - A[5] * A[7]) - A[1] * (A[3] * A[8] - A[5] * A[6]) + A[2] * (A[3] * A[7] - A[4] * A[6]);
}

export function mat3Inv(A: Mat3): Mat3 {
  const det = mat3Det(A);
  const safeDet = Math.abs(det) > 1e-14 ? det : det >= 0 ? 1e-14 : -1e-14;
  const inv = 1.0 / safeDet;
  return [
    (A[4] * A[8] - A[5] * A[7]) * inv,
    (A[2] * A[7] - A[1] * A[8]) * inv,
    (A[1] * A[5] - A[2] * A[4]) * inv,
    (A[5] * A[6] - A[3] * A[8]) * inv,
    (A[0] * A[8] - A[2] * A[6]) * inv,
    (A[2] * A[3] - A[0] * A[5]) * inv,
    (A[3] * A[7] - A[4] * A[6]) * inv,
    (A[1] * A[6] - A[0] * A[7]) * inv,
    (A[0] * A[4] - A[1] * A[3]) * inv,
  ];
}

export function mat3Mul(A: Mat3, B: Mat3): Mat3 {
  return [
    A[0] * B[0] + A[1] * B[3] + A[2] * B[6],
    A[0] * B[1] + A[1] * B[4] + A[2] * B[7],
    A[0] * B[2] + A[1] * B[5] + A[2] * B[8],
    A[3] * B[0] + A[4] * B[3] + A[5] * B[6],
    A[3] * B[1] + A[4] * B[4] + A[5] * B[7],
    A[3] * B[2] + A[4] * B[5] + A[5] * B[8],
    A[6] * B[0] + A[7] * B[3] + A[8] * B[6],
    A[6] * B[1] + A[7] * B[4] + A[8] * B[7],
    A[6] * B[2] + A[7] * B[5] + A[8] * B[8],
  ];
}

export function mat3Transpose(A: Mat3): Mat3 {
  return [A[0], A[3], A[6], A[1], A[4], A[7], A[2], A[5], A[8]];
}

function jacobiSymEigen3(C: Mat3): { eigenvalues: [number, number, number]; eigenvectors: [number, number, number][] } {
  const A = [...C] as Mat3;
  const V: Mat3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];

  for (let sweep = 0; sweep < 15; sweep++) {
    const pairs: [number, number][] = [
      [0, 1],
      [0, 2],
      [1, 2],
    ];
    let offDiag = 0;
    for (const [p, q] of pairs) {
      const apq = A[p * 3 + q]!;
      offDiag += Math.abs(apq);
      if (Math.abs(apq) < 1e-14) continue;
      const app = A[p * 3 + p]!;
      const aqq = A[q * 3 + q]!;
      const tau = (aqq - app) / (2.0 * apq);
      const t = tau >= 0 ? 1.0 / (tau + Math.sqrt(1.0 + tau * tau)) : -1.0 / (-tau + Math.sqrt(1.0 + tau * tau));
      const c = 1.0 / Math.sqrt(1.0 + t * t);
      const s = t * c;

      A[p * 3 + p] = app - t * apq;
      A[q * 3 + q] = aqq + t * apq;
      A[p * 3 + q] = 0;
      A[q * 3 + p] = 0;

      for (let r = 0; r < 3; r++) {
        if (r !== p && r !== q) {
          const arp = A[r * 3 + p]!;
          const arq = A[r * 3 + q]!;
          A[r * 3 + p] = c * arp - s * arq;
          A[p * 3 + r] = A[r * 3 + p]!;
          A[r * 3 + q] = s * arp + c * arq;
          A[q * 3 + r] = A[r * 3 + q]!;
        }
        const vrp = V[r * 3 + p]!;
        const vrq = V[r * 3 + q]!;
        V[r * 3 + p] = c * vrp - s * vrq;
        V[r * 3 + q] = s * vrp + c * vrq;
      }
    }
    if (offDiag < 1e-13) break;
  }

  return {
    eigenvalues: [Math.max(1e-12, A[0]), Math.max(1e-12, A[4]), Math.max(1e-12, A[8])],
    eigenvectors: [
      [V[0], V[3], V[6]],
      [V[1], V[4], V[7]],
      [V[2], V[5], V[8]],
    ],
  };
}

/**
 * Evaluates exact hyperelastic / anisotropic biological constitutive response for deformation gradient `F`.
 * Guaranteed stress-free at `F = I` (`S = 0`, `sigma = 0`, `vonMises = 0`).
 */
export function evaluateHyperelasticStress(F: Mat3, mat: FebioMaterial): ConstitutiveStressResult {
  const FT = mat3Transpose(F);
  const C = mat3Mul(FT, F);
  const Cinv = mat3Inv(C);
  const Jraw = mat3Det(F);
  const J = Math.max(1e-6, Jraw);
  const params = deriveConstitutiveParameters(mat);
  const matType = mat.type.toLowerCase();

  let W = 0;
  let S: Mat3;

  if (matType.includes("ogden") && !matType.includes("holzapfel") && !matType.includes("hgo")) {
    const mu = mat.ogdenMu ?? params.shearModulusMu;
    const alpha = mat.ogdenAlpha ?? 2.0;
    const K = params.bulkModulusK;
    const { eigenvalues, eigenvectors } = jacobiSymEigen3(C);
    const lambdas = eigenvalues.map((ev) => Math.sqrt(ev)) as [number, number, number];
    const Jm13 = Math.pow(J, -1.0 / 3.0);
    const barLambdas = lambdas.map((l) => l * Jm13) as [number, number, number];
    const barPowers = barLambdas.map((bl) => Math.pow(bl, alpha)) as [number, number, number];
    const sumBarPowers = barPowers[0] + barPowers[1] + barPowers[2];

    const safeAlpha = Math.abs(alpha) > 1e-6 ? alpha : 2.0;
    W = (mu / safeAlpha) * (sumBarPowers - 3.0) + 0.5 * K * (J - 1.0) * (J - 1.0);

    const sPrincipal = [0, 1, 2].map((a) => {
      const isoPart = mu * (barPowers[a]! - sumBarPowers / 3.0);
      const volPart = K * J * (J - 1.0);
      return (isoPart + volPart) / eigenvalues[a]!;
    });

    S = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let a = 0; a < 3; a++) {
      const n = eigenvectors[a]!;
      const sa = sPrincipal[a]!;
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < 3; j++) {
          S[i * 3 + j] = S[i * 3 + j]! + sa * n[i]! * n[j]!;
        }
      }
    }
  } else {
    const c1 = params.c1;
    const c2 = matType.includes("neo") ? 0.0 : params.c2;
    const K = params.bulkModulusK;

    const I1 = C[0] + C[4] + C[8];
    const C2 = mat3Mul(C, C);
    const trC2 = C2[0] + C2[4] + C2[8];
    const I2 = 0.5 * (I1 * I1 - trC2);
    const lnJ = Math.log(J);

    // Compressible Mooney-Rivlin / Neo-Hookean (stress-free at F = I)
    W = c1 * (I1 - 3.0 - 2.0 * lnJ) + c2 * (I2 - 3.0 - 4.0 * lnJ) + 0.5 * K * (J - 1.0) * (J - 1.0);

    const volCoeff = K * J * (J - 1.0) - 2.0 * c1 - 4.0 * c2;
    S = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let i = 0; i < 3; i++) {
      for (let j = 0; j < 3; j++) {
        const delta = i === j ? 1.0 : 0.0;
        const idx = i * 3 + j;
        S[idx] = 2.0 * c1 * delta + 2.0 * c2 * (I1 * delta - C[idx]!) + volCoeff * Cinv[idx]!;
      }
    }

    // Holzapfel-Gasser-Ogden (HGO) anisotropic collagen fiber reinforcement
    if (matType.includes("hgo") || matType.includes("holzapfel") || (mat.k1 !== undefined && mat.k1 > 0)) {
      const k1 = mat.k1 ?? Math.max(0.5, params.shearModulusMu);
      const k2 = Math.max(1e-4, mat.k2 ?? 2.0);
      const dir = mat.fiberDirection ?? [1, 0, 0];
      const norm = Math.hypot(dir[0], dir[1], dir[2]) || 1.0;
      const a0: [number, number, number] = [dir[0] / norm, dir[1] / norm, dir[2] / norm];

      const Ca0: [number, number, number] = [
        C[0] * a0[0] + C[1] * a0[1] + C[2] * a0[2],
        C[3] * a0[0] + C[4] * a0[1] + C[5] * a0[2],
        C[6] * a0[0] + C[7] * a0[1] + C[8] * a0[2],
      ];
      const I4 = a0[0] * Ca0[0] + a0[1] * Ca0[1] + a0[2] * Ca0[2];
      const stretchExcess = Math.max(0.0, I4 - 1.0);
      if (stretchExcess > 0) {
        const expTerm = Math.exp(Math.min(40.0, k2 * stretchExcess * stretchExcess));
        W += (k1 / (2.0 * k2)) * (expTerm - 1.0);
        const fibCoeff = 2.0 * k1 * stretchExcess * expTerm;
        for (let i = 0; i < 3; i++) {
          for (let j = 0; j < 3; j++) {
            S[i * 3 + j] = S[i * 3 + j]! + fibCoeff * a0[i]! * a0[j]!;
          }
        }
      }
    }
  }

  const P = mat3Mul(F, S);
  const FSFT = mat3Mul(P, FT);
  const invJ = 1.0 / J;
  const sigma = FSFT.map((v) => v * invJ) as Mat3;

  const s11 = sigma[0];
  const s22 = sigma[4];
  const s33 = sigma[8];
  const s12 = sigma[1];
  const s23 = sigma[5];
  const s13 = sigma[2];
  const vonMises = Math.sqrt(
    Math.max(
      0,
      0.5 *
        ((s11 - s22) * (s11 - s22) +
          (s22 - s33) * (s22 - s33) +
          (s33 - s11) * (s33 - s11) +
          6.0 * (s12 * s12 + s23 * s23 + s13 * s13)),
    ),
  );

  return { W, J, P, S, sigma, vonMises };
}
