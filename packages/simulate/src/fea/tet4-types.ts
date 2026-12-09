// SPDX-License-Identifier: AGPL-3.0-or-later

import type { OrthotropicMaterialProps } from "./aerospace-materials.js";

export class InvertedElementError extends Error {
  public readonly detJ: number;
  public readonly gaussPoint?: number | undefined;

  constructor(message: string, detJ: number, gaussPoint?: number) {
    super(message);
    this.name = "InvertedElementError";
    this.detJ = detJ;
    this.gaussPoint = gaussPoint;
  }
}

export interface Tet4Mesh {
  /** Node coordinates [x0, y0, z0, x1, y1, z1, ...]. */
  nodeCoords: Float32Array;
  /** Optional double-precision node coordinates [x0, y0, z0, ...] used internally by FeaSolver when provided. */
  nodeCoords64?: Float64Array | undefined;
  /** Tetrahedral element vertex indices [e0_0, ... e0_3, ...]. */
  elements: Uint32Array;
  /** Total number of nodes. */
  numNodes: number;
  /** Total number of elements. */
  numElements: number;
  /** Element formulation order: 'linear' (Tet4, 4 nodes) or 'quadratic' (Tet10, 10 nodes). Default: 'linear'. */
  elementOrder?: "linear" | "quadratic" | undefined;
  /** Number of nodes per element (4 for Tet4, 10 for Tet10). Default: 4. */
  nodesPerElement?: number | undefined;
  /** Mapping from boundary patch / port name to node indices on that boundary. */
  boundaryNodes: Map<string, number[]>;
  /** Mapping from boundary patch / port name to surface triangular face node triples. */
  boundaryFaces?: Map<string, [number, number, number][]> | undefined;
}

export interface MaterialProperties {
  /** Young's modulus in Pa (e.g., 70e9 for Aluminum, 210e9 for Steel). */
  E: number;
  /** Poisson's ratio (e.g., 0.33 for Aluminum, 0.30 for Steel). */
  nu: number;
  /** Material density in kg/m^3 (e.g., 2700 for Aluminum). */
  rho?: number | undefined;
  /** Yield strength in Pa (e.g., 270e6 for Aluminum 6061-T6). */
  yieldStrength?: number | undefined;
  /** Mass-proportional Rayleigh damping coefficient (alpha_M in C = alpha_M * M + beta_K * K). */
  alphaM?: number | undefined;
  /** Stiffness-proportional Rayleigh damping coefficient (beta_K in C = alpha_M * M + beta_K * K). */
  betaK?: number | undefined;
  /** Optional 3D orthotropic elasticity constitutive properties (used instead of isotropic E, nu when provided). */
  orthotropic?: OrthotropicMaterialProps | undefined;
  /** Optional J2 von Mises elastoplasticity with linear isotropic hardening. */
  plasticity?: { yieldStress: number; hardeningModulus: number } | undefined;
}

export interface FeaBoundaryConditions {
  /** Set of fixed node indices (Dirichlet: ux = uy = uz = 0). */
  fixedNodes: Set<number>;
  /** Optional set of individual fixed global DOF indices (3 * nodeIndex + d, where d in {0, 1, 2}). */
  fixedDofs?: Set<number> | undefined;
  /** Optional prescribed non-zero Dirichlet displacements mapped by global DOF index -> displacement in meters. */
  prescribedDisplacements?: Map<number, number> | undefined;
  /** Applied point loads: nodeIndex -> [Fx, Fy, Fz] in Newtons. */
  nodalLoads: Map<number, [number, number, number]>;
  /** Enable geometrically non-linear corotational kinematics to eliminate artificial stress under rigid rotations. */
  corotational?: boolean | undefined;
  /** Enable transient dynamic elastodynamics (M*u'' + C*u' + K*u = F) via Newmark-beta integration. */
  transient?: boolean | undefined;
  /** Transient time step size in seconds (e.g., 0.005 = 5ms). */
  dt?: number | undefined;
  /** Whether to reset velocity and acceleration states to zero. */
  resetDynamics?: boolean | undefined;
  /** Allow solving static systems with fewer than 6 constrained DOFs per connected component (e.g., free-free tests). */
  allowUnconstrained?: boolean | undefined;
  /** Return partial results with `converged: false` instead of throwing when the linear/nonlinear solver fails to converge. */
  allowUnconverged?: boolean | undefined;
  /** Linear solver preconditioner: diagonal Jacobi (default) or Smoothed-Aggregation AMG ("amg"). */
  preconditioner?: "jacobi" | "amg" | undefined;
}

export interface FeaStepResult {
  /** Nodal displacement vectors [ux0, uy0, uz0, ux1, uy1, uz1, ...]. */
  displacements: Float32Array;
  /** Double-precision nodal displacement vectors [ux0, uy0, uz0, ...]. */
  displacements64?: Float64Array | undefined;
  /** Nodal velocity vectors [vx0, vy0, vz0, vx1, vy1, vz1, ...]. Present when transient is true. */
  velocities?: Float32Array | undefined;
  /** Double-precision nodal velocity vectors. Present when transient is true. */
  velocities64?: Float64Array | undefined;
  /** Nodal acceleration vectors [ax0, ay0, az0, ax1, ay1, az1, ...]. Present when transient is true. */
  accelerations?: Float32Array | undefined;
  /** Double-precision nodal acceleration vectors. Present when transient is true. */
  accelerations64?: Float64Array | undefined;
  /** Per-element von Mises stresses in Pa. */
  elementVonMises: Float32Array;
  /** Double-precision per-element von Mises stresses in Pa. */
  elementVonMises64?: Float64Array | undefined;
  /** Per-node von Mises stresses in Pa (computed from averaged 6-component nodal stress tensors). */
  nodalVonMises: Float32Array;
  /** Double-precision per-node von Mises stresses in Pa. */
  nodalVonMises64?: Float64Array | undefined;
  /** Maximum displacement magnitude in meters. */
  maxDisplacement: number;
  /** Maximum von Mises stress in Pa. */
  maxVonMisesStress: number;
  /** Safety factor relative to yield strength (if specified); `Infinity` when maxVonMisesStress < 1e-6 Pa. */
  safetyFactor?: number | undefined;
  /** Whether the linear (and static corotational) solver converged to the target tolerance. */
  converged?: boolean | undefined;
  /** Total linear solver iterations executed in this step. */
  iterations?: number | undefined;
  /** Final true relative residual ||b - A x||_2 / ||b||_2 (or nonlinear equilibrium residual for corotational static). */
  relativeResidual?: number | undefined;
  /** Global nodal reaction force vector (R = K_unconstrained * u - F_ext at constrained DOFs, 0 elsewhere) on static solves. */
  reactionForces?: Float64Array | undefined;
  /** Global static force equilibrium residual ||sum F_ext + sum R||_2 / max(||sum F_ext||_2, 1e-30). */
  equilibriumResidual?: number | undefined;
}

export interface MeshQualityMetrics {
  /** Minimum scaled Jacobian determinant (should be > 0.2, negative means inverted element). */
  minJacobian: number;
  /** Maximum scaled Jacobian determinant (ideal is 1.0). */
  maxJacobian: number;
  /** Average scaled Jacobian determinant across all elements. */
  avgJacobian: number;
  /** Minimum aspect ratio across all elements. */
  minAspectRatio: number;
  /** Maximum aspect ratio across all elements (ideal < 3.0, acceptable < 10.0). */
  maxAspectRatio: number;
  /** Average aspect ratio. */
  avgAspectRatio: number;
  /** Total number of inverted or degenerate elements (Jacobian <= 0). */
  numInvertedElements: number;
  /** Per-element scaled Jacobian values. */
  elementJacobians: Float32Array;
  /** Per-element aspect ratios. */
  elementAspectRatios: Float32Array;
}
