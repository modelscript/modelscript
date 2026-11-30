// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * WebAssembly 3D CAD Marching Cubes, Dynamic Trajectory Clearance, and Constrained FABRIK IK Kernels.
 *
 * Provides zero-GC linear-memory implementations of:
 * - Watertight 3D Marching Cubes iso-surface extraction (`cad_marching_cubes_grid`)
 * - Multi-step articulated trajectory clearance sweep with thermal expansion (`cad_dynamic_clearance_trajectory`)
 * - Constrained FABRIK kinematic chain inverse kinematics solver (`cad_fabrik_ik_solve`)
 */

import { atomicChunkAlloc, atomicChunkFree } from "../core/array";
import { cad_aabb_distance, cad_mesh_pair_min_clearance } from "./wasm_bsp_bvh";

// ─────────────────────────────────────────────────────────────────────────────
// Marching Cubes Lookup Tables (Watertight Montani-Scateni Disambiguation, CCW)
// ─────────────────────────────────────────────────────────────────────────────

const MC_EDGE_TABLE: StaticArray<i32> = [
  0x000, 0x109, 0x203, 0x30a, 0x406, 0x50f, 0x605, 0x70c, 0x80c, 0x905, 0xa0f, 0xb06, 0xc0a, 0xd03, 0xe09, 0xf00,
  0x190, 0x099, 0x393, 0x29a, 0x596, 0x49f, 0x795, 0x69c, 0x99c, 0x895, 0xb9f, 0xa96, 0xd9a, 0xc93, 0xf99, 0xe90,
  0x230, 0x339, 0x033, 0x13a, 0x636, 0x73f, 0x435, 0x53c, 0xa3c, 0xb35, 0x83f, 0x936, 0xe3a, 0xf33, 0xc39, 0xd30,
  0x3a0, 0x2a9, 0x1a3, 0x0aa, 0x7a6, 0x6af, 0x5a5, 0x4ac, 0xbac, 0xaa5, 0x9af, 0x8a6, 0xfaa, 0xea3, 0xda9, 0xca0,
  0x460, 0x569, 0x663, 0x76a, 0x066, 0x16f, 0x265, 0x36c, 0xc6c, 0xd65, 0xe6f, 0xf66, 0x86a, 0x963, 0xa69, 0xb60,
  0x5f0, 0x4f9, 0x7f3, 0x6fa, 0x1f6, 0x0ff, 0x3f5, 0x2fc, 0xdfc, 0xcf5, 0xfff, 0xef6, 0x9fa, 0x8f3, 0xbf9, 0xaf0,
  0x650, 0x759, 0x453, 0x55a, 0x256, 0x35f, 0x055, 0x15c, 0xe5c, 0xf55, 0xc5f, 0xd56, 0xa5a, 0xb53, 0x859, 0x950,
  0x7c0, 0x6c9, 0x5c3, 0x4ca, 0x3c6, 0x2cf, 0x1c5, 0x0cc, 0xfcc, 0xec5, 0xdcf, 0xcc6, 0xbca, 0xac3, 0x9c9, 0x8c0,
  0x8c0, 0x9c9, 0xac3, 0xbca, 0xcc6, 0xdcf, 0xec5, 0xfcc, 0x0cc, 0x1c5, 0x2cf, 0x3c6, 0x4ca, 0x5c3, 0x6c9, 0x7c0,
  0x950, 0x859, 0xb53, 0xa5a, 0xd56, 0xc5f, 0xf55, 0xe5c, 0x15c, 0x055, 0x35f, 0x256, 0x55a, 0x453, 0x759, 0x650,
  0xaf0, 0xbf9, 0x8f3, 0x9fa, 0xef6, 0xfff, 0xcf5, 0xdfc, 0x2fc, 0x3f5, 0x0ff, 0x1f6, 0x6fa, 0x7f3, 0x4f9, 0x5f0,
  0xb60, 0xa69, 0x963, 0x86a, 0xf66, 0xe6f, 0xd65, 0xc6c, 0x36c, 0x265, 0x16f, 0x066, 0x76a, 0x663, 0x569, 0x460,
  0xca0, 0xda9, 0xea3, 0xfaa, 0x8a6, 0x9af, 0xaa5, 0xbac, 0x4ac, 0x5a5, 0x6af, 0x7a6, 0x0aa, 0x1a3, 0x2a9, 0x3a0,
  0xd30, 0xc39, 0xf33, 0xe3a, 0x936, 0x83f, 0xb35, 0xa3c, 0x53c, 0x435, 0x73f, 0x636, 0x13a, 0x033, 0x339, 0x230,
  0xe90, 0xf99, 0xc93, 0xd9a, 0xa96, 0xb9f, 0x895, 0x99c, 0x69c, 0x795, 0x49f, 0x596, 0x29a, 0x393, 0x099, 0x190,
  0xf00, 0xe09, 0xd03, 0xc0a, 0xb06, 0xa0f, 0x905, 0x80c, 0x70c, 0x605, 0x50f, 0x406, 0x30a, 0x203, 0x109, 0x000,
];

const MC_TRI_TABLE: StaticArray<i32> = [
  -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   1,  0,  9, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   9,  1,  3,  3,  8,  9, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   2,  1, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8,  2,  1, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  10,  2,  0,  0,  9, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   3,  8,  9,  2,  3,  9,  2,  9, 10, -1, -1, -1, -1, -1, -1, -1,
   3,  2, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   8,  0,  2,  2, 11,  8, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   3,  2, 11,  1,  0,  9, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   2, 11,  8,  1,  2,  8,  1,  8,  9, -1, -1, -1, -1, -1, -1, -1,
  11,  3,  1,  1, 10, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   1, 10, 11,  0,  1, 11,  0, 11,  8, -1, -1, -1, -1, -1, -1, -1,
   0,  9, 10,  3,  0, 10,  3, 10, 11, -1, -1, -1, -1, -1, -1, -1,
  11,  8,  9,  9, 10, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   7,  4,  8, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   4,  0,  3,  3,  7,  4, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   1,  0,  9,  7,  4,  8, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   9,  1,  3,  3,  7,  4,  3,  4,  9, -1, -1, -1, -1, -1, -1, -1,
   2,  1, 10,  7,  4,  8, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   4,  0,  3,  3,  7,  4,  2,  1, 10, -1, -1, -1, -1, -1, -1, -1,
  10,  2,  0,  0,  9, 10,  7,  4,  8, -1, -1, -1, -1, -1, -1, -1,
  10,  2,  3, 10,  3,  7,  7,  4,  9,  7,  9, 10, -1, -1, -1, -1,
   3,  2, 11,  7,  4,  8, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  2, 11,  0, 11,  7,  0,  7,  4, -1, -1, -1, -1, -1, -1, -1,
   3,  2, 11,  1,  0,  9,  7,  4,  8, -1, -1, -1, -1, -1, -1, -1,
   9,  1,  2,  9,  2, 11,  9, 11,  7,  7,  4,  9, -1, -1, -1, -1,
  11,  3,  1,  1, 10, 11,  7,  4,  8, -1, -1, -1, -1, -1, -1, -1,
   0,  1, 10,  4,  0, 10,  4, 10, 11, 11,  7,  4, -1, -1, -1, -1,
   0,  9, 10,  3,  0, 10,  3, 10, 11,  7,  4,  8, -1, -1, -1, -1,
   4,  9, 10,  7,  4, 10,  7, 10, 11, -1, -1, -1, -1, -1, -1, -1,
   4,  5,  9, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8,  4,  5,  9, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   5,  1,  0,  0,  4,  5, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   1,  3,  8,  1,  8,  4,  1,  4,  5, -1, -1, -1, -1, -1, -1, -1,
   2,  1, 10,  4,  5,  9, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8,  2,  1, 10,  4,  5,  9, -1, -1, -1, -1, -1, -1, -1,
  10,  2,  0,  0,  4,  5,  0,  5, 10, -1, -1, -1, -1, -1, -1, -1,
  10,  2,  3, 10,  3,  8, 10,  8,  4,  4,  5, 10, -1, -1, -1, -1,
   3,  2, 11,  4,  5,  9, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   8,  0,  2,  2, 11,  8,  4,  5,  9, -1, -1, -1, -1, -1, -1, -1,
   3,  2, 11,  5,  1,  0,  0,  4,  5, -1, -1, -1, -1, -1, -1, -1,
   1,  2, 11,  5,  1, 11,  5, 11,  8,  8,  4,  5, -1, -1, -1, -1,
  11,  3,  1,  1, 10, 11,  4,  5,  9, -1, -1, -1, -1, -1, -1, -1,
   1, 10, 11,  0,  1, 11,  0, 11,  8,  4,  5,  9, -1, -1, -1, -1,
  11,  3,  0, 11,  0,  4,  4,  5, 10,  4, 10, 11, -1, -1, -1, -1,
   5, 10, 11,  4,  5, 11,  4, 11,  8, -1, -1, -1, -1, -1, -1, -1,
   8,  7,  5,  5,  9,  8, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  7,  9,  0,  7,  7,  5,  9, -1, -1, -1, -1, -1, -1, -1,
   5,  1,  0,  5,  0,  8,  8,  7,  5, -1, -1, -1, -1, -1, -1, -1,
   5,  1,  3,  3,  7,  5, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   2,  1, 10,  8,  7,  5,  5,  9,  8, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  7,  9,  0,  7,  7,  5,  9,  2,  1, 10, -1, -1, -1, -1,
   0,  8,  7,  2,  0,  7,  2,  7,  5,  2,  5, 10, -1, -1, -1, -1,
   2,  3,  7, 10,  2,  7,  7,  5, 10, -1, -1, -1, -1, -1, -1, -1,
   3,  2, 11,  8,  7,  5,  5,  9,  8, -1, -1, -1, -1, -1, -1, -1,
   2, 11,  7,  0,  2,  7,  0,  7,  5,  0,  5,  9, -1, -1, -1, -1,
   3,  2, 11,  5,  1,  0,  5,  0,  8,  8,  7,  5, -1, -1, -1, -1,
   5,  1,  2,  5,  2, 11, 11,  7,  5, -1, -1, -1, -1, -1, -1, -1,
  11,  3,  1,  1, 10, 11,  8,  7,  5,  5,  9,  8, -1, -1, -1, -1,
   0,  1, 10, 10, 11,  7, 10,  7,  5,  0, 10,  5,  0,  5,  9, -1,
  11,  3,  0,  0,  8,  7, 11,  0,  7, 11,  7,  5,  5, 10, 11, -1,
  11,  7,  5,  5, 10, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   5,  6, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8,  5,  6, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   1,  0,  9,  5,  6, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   9,  1,  3,  3,  8,  9,  5,  6, 10, -1, -1, -1, -1, -1, -1, -1,
   6,  2,  1,  1,  5,  6, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8,  6,  2,  1,  1,  5,  6, -1, -1, -1, -1, -1, -1, -1,
   2,  0,  9,  2,  9,  5,  2,  5,  6, -1, -1, -1, -1, -1, -1, -1,
   2,  3,  8,  6,  2,  8,  6,  8,  9,  9,  5,  6, -1, -1, -1, -1,
   3,  2, 11,  5,  6, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   8,  0,  2,  2, 11,  8,  5,  6, 10, -1, -1, -1, -1, -1, -1, -1,
   3,  2, 11,  1,  0,  9,  5,  6, 10, -1, -1, -1, -1, -1, -1, -1,
   2, 11,  8,  1,  2,  8,  1,  8,  9,  5,  6, 10, -1, -1, -1, -1,
  11,  3,  1,  1,  5,  6,  1,  6, 11, -1, -1, -1, -1, -1, -1, -1,
   8,  0,  1,  8,  1,  5,  5,  6, 11,  5, 11,  8, -1, -1, -1, -1,
  11,  3,  0, 11,  0,  9, 11,  9,  5,  5,  6, 11, -1, -1, -1, -1,
   6, 11,  8,  5,  6,  8,  5,  8,  9, -1, -1, -1, -1, -1, -1, -1,
   7,  4,  8,  5,  6, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   4,  0,  3,  3,  7,  4,  5,  6, 10, -1, -1, -1, -1, -1, -1, -1,
   1,  0,  9,  7,  4,  8,  5,  6, 10, -1, -1, -1, -1, -1, -1, -1,
   9,  1,  3,  3,  7,  4,  3,  4,  9,  5,  6, 10, -1, -1, -1, -1,
   6,  2,  1,  1,  5,  6,  7,  4,  8, -1, -1, -1, -1, -1, -1, -1,
   4,  0,  3,  3,  7,  4,  6,  2,  1,  1,  5,  6, -1, -1, -1, -1,
   2,  0,  9,  2,  9,  5,  2,  5,  6,  7,  4,  8, -1, -1, -1, -1,
   6,  2,  3,  6,  3,  7,  7,  4,  9,  6,  7,  9,  9,  5,  6, -1,
   3,  2, 11,  7,  4,  8,  5,  6, 10, -1, -1, -1, -1, -1, -1, -1,
   0,  2, 11,  0, 11,  7,  0,  7,  4,  5,  6, 10, -1, -1, -1, -1,
   3,  2, 11,  1,  0,  9,  7,  4,  8,  5,  6, 10, -1, -1, -1, -1,
   9,  1,  2,  9,  2, 11,  9, 11,  7,  7,  4,  9,  5,  6, 10, -1,
  11,  3,  1,  1,  5,  6,  1,  6, 11,  7,  4,  8, -1, -1, -1, -1,
   4,  0,  1,  4,  1,  5,  5,  6, 11,  4,  5, 11, 11,  7,  4, -1,
  11,  3,  0, 11,  0,  9, 11,  9,  5,  5,  6, 11,  7,  4,  8, -1,
  11,  7,  4,  4,  9,  5, 11,  4,  5,  5,  6, 11, -1, -1, -1, -1,
   9,  4,  6,  6, 10,  9, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8,  9,  4,  6,  6, 10,  9, -1, -1, -1, -1, -1, -1, -1,
   1,  0,  4, 10,  1,  4,  4,  6, 10, -1, -1, -1, -1, -1, -1, -1,
   3,  8,  4,  1,  3,  4,  1,  4,  6,  1,  6, 10, -1, -1, -1, -1,
   6,  2,  1,  6,  1,  9,  9,  4,  6, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8,  6,  2,  1,  6,  1,  9,  9,  4,  6, -1, -1, -1, -1,
   6,  2,  0,  0,  4,  6, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   6,  2,  3,  6,  3,  8,  8,  4,  6, -1, -1, -1, -1, -1, -1, -1,
   3,  2, 11,  9,  4,  6,  6, 10,  9, -1, -1, -1, -1, -1, -1, -1,
   8,  0,  2,  2, 11,  8,  9,  4,  6,  6, 10,  9, -1, -1, -1, -1,
   3,  2, 11,  1,  0,  4, 10,  1,  4,  4,  6, 10, -1, -1, -1, -1,
   1,  2, 11, 11,  8,  4, 11,  4,  6,  1, 11,  6,  1,  6, 10, -1,
   1,  9,  4,  3,  1,  4,  3,  4,  6,  3,  6, 11, -1, -1, -1, -1,
   8,  0,  1,  1,  9,  4,  8,  1,  4,  8,  4,  6,  6, 11,  8, -1,
   3,  0,  4, 11,  3,  4,  4,  6, 11, -1, -1, -1, -1, -1, -1, -1,
   8,  4,  6,  6, 11,  8, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   6, 10,  9,  7,  6,  9,  7,  9,  8, -1, -1, -1, -1, -1, -1, -1,
   9,  0,  3,  9,  3,  7,  7,  6, 10,  7, 10,  9, -1, -1, -1, -1,
  10,  1,  0, 10,  0,  8, 10,  8,  7,  7,  6, 10, -1, -1, -1, -1,
  10,  1,  3,  3,  7,  6,  3,  6, 10, -1, -1, -1, -1, -1, -1, -1,
   2,  1,  9,  6,  2,  9,  6,  9,  8,  8,  7,  6, -1, -1, -1, -1,
   9,  0,  3,  3,  7,  6,  3,  6,  2,  9,  3,  2,  2,  1,  9, -1,
   2,  0,  8,  2,  8,  7,  2,  7,  6, -1, -1, -1, -1, -1, -1, -1,
   6,  2,  3,  3,  7,  6, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   3,  2, 11,  6, 10,  9,  7,  6,  9,  7,  9,  8, -1, -1, -1, -1,
   9,  0,  2,  2, 11,  7,  7,  6, 10,  2,  7, 10,  2, 10,  9, -1,
   3,  2, 11, 10,  1,  0, 10,  0,  8, 10,  8,  7,  7,  6, 10, -1,
  10,  1,  2,  2, 11,  7, 10,  2,  7,  7,  6, 10, -1, -1, -1, -1,
   3,  1,  9,  3,  9,  8,  8,  7,  6,  3,  8,  6,  3,  6, 11, -1,
   0,  1,  9,  7,  6, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  11,  3,  0,  0,  8,  7, 11,  0,  7,  7,  6, 11, -1, -1, -1, -1,
   7,  6, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   6,  7, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8,  6,  7, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   1,  0,  9,  6,  7, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   9,  1,  3,  3,  8,  9,  6,  7, 11, -1, -1, -1, -1, -1, -1, -1,
   2,  1, 10,  6,  7, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8,  2,  1, 10,  6,  7, 11, -1, -1, -1, -1, -1, -1, -1,
  10,  2,  0,  0,  9, 10,  6,  7, 11, -1, -1, -1, -1, -1, -1, -1,
   3,  8,  9,  2,  3,  9,  2,  9, 10,  6,  7, 11, -1, -1, -1, -1,
   7,  3,  2,  2,  6,  7, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   8,  0,  2,  2,  6,  7,  2,  7,  8, -1, -1, -1, -1, -1, -1, -1,
   7,  3,  2,  2,  6,  7,  1,  0,  9, -1, -1, -1, -1, -1, -1, -1,
   9,  1,  2,  9,  2,  6,  6,  7,  8,  6,  8,  9, -1, -1, -1, -1,
   3,  1, 10,  3, 10,  6,  3,  6,  7, -1, -1, -1, -1, -1, -1, -1,
   8,  0,  1,  8,  1, 10,  8, 10,  6,  6,  7,  8, -1, -1, -1, -1,
   3,  0,  9,  7,  3,  9,  7,  9, 10, 10,  6,  7, -1, -1, -1, -1,
   7,  8,  9,  6,  7,  9,  6,  9, 10, -1, -1, -1, -1, -1, -1, -1,
  11,  6,  4,  4,  8, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   4,  0,  3,  4,  3, 11, 11,  6,  4, -1, -1, -1, -1, -1, -1, -1,
   1,  0,  9, 11,  6,  4,  4,  8, 11, -1, -1, -1, -1, -1, -1, -1,
   3, 11,  6,  1,  3,  6,  1,  6,  4,  1,  4,  9, -1, -1, -1, -1,
   2,  1, 10, 11,  6,  4,  4,  8, 11, -1, -1, -1, -1, -1, -1, -1,
   4,  0,  3,  4,  3, 11, 11,  6,  4,  2,  1, 10, -1, -1, -1, -1,
  10,  2,  0,  0,  9, 10, 11,  6,  4,  4,  8, 11, -1, -1, -1, -1,
  10,  2,  3,  3, 11,  6, 10,  3,  6, 10,  6,  4,  4,  9, 10, -1,
   3,  2,  6,  8,  3,  6,  6,  4,  8, -1, -1, -1, -1, -1, -1, -1,
   4,  0,  2,  2,  6,  4, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   3,  2,  6,  8,  3,  6,  6,  4,  8,  1,  0,  9, -1, -1, -1, -1,
   1,  2,  6,  9,  1,  6,  6,  4,  9, -1, -1, -1, -1, -1, -1, -1,
   1, 10,  6,  3,  1,  6,  3,  6,  4,  3,  4,  8, -1, -1, -1, -1,
   4,  0,  1,  4,  1, 10, 10,  6,  4, -1, -1, -1, -1, -1, -1, -1,
   3,  0,  9,  9, 10,  6,  9,  6,  4,  3,  9,  4,  3,  4,  8, -1,
  10,  6,  4,  4,  9, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   4,  5,  9,  6,  7, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8,  4,  5,  9,  6,  7, 11, -1, -1, -1, -1, -1, -1, -1,
   5,  1,  0,  0,  4,  5,  6,  7, 11, -1, -1, -1, -1, -1, -1, -1,
   1,  3,  8,  1,  8,  4,  1,  4,  5,  6,  7, 11, -1, -1, -1, -1,
   2,  1, 10,  4,  5,  9,  6,  7, 11, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8,  2,  1, 10,  4,  5,  9,  6,  7, 11, -1, -1, -1, -1,
  10,  2,  0,  0,  4,  5,  0,  5, 10,  6,  7, 11, -1, -1, -1, -1,
  10,  2,  3, 10,  3,  8, 10,  8,  4,  4,  5, 10,  6,  7, 11, -1,
   7,  3,  2,  2,  6,  7,  4,  5,  9, -1, -1, -1, -1, -1, -1, -1,
   8,  0,  2,  2,  6,  7,  2,  7,  8,  4,  5,  9, -1, -1, -1, -1,
   7,  3,  2,  2,  6,  7,  5,  1,  0,  0,  4,  5, -1, -1, -1, -1,
   5,  1,  2,  5,  2,  6,  6,  7,  8,  5,  6,  8,  8,  4,  5, -1,
   3,  1, 10,  3, 10,  6,  3,  6,  7,  4,  5,  9, -1, -1, -1, -1,
   8,  0,  1,  8,  1, 10,  8, 10,  6,  6,  7,  8,  4,  5,  9, -1,
   7,  3,  0,  7,  0,  4,  4,  5, 10,  7,  4, 10, 10,  6,  7, -1,
   8,  4,  5,  5, 10,  6,  8,  5,  6,  6,  7,  8, -1, -1, -1, -1,
   5,  9,  8,  6,  5,  8,  6,  8, 11, -1, -1, -1, -1, -1, -1, -1,
   9,  0,  3,  9,  3, 11,  9, 11,  6,  6,  5,  9, -1, -1, -1, -1,
   1,  0,  8,  5,  1,  8,  5,  8, 11, 11,  6,  5, -1, -1, -1, -1,
   1,  3, 11,  1, 11,  6,  1,  6,  5, -1, -1, -1, -1, -1, -1, -1,
   2,  1, 10,  5,  9,  8,  6,  5,  8,  6,  8, 11, -1, -1, -1, -1,
   9,  0,  3,  9,  3, 11,  9, 11,  6,  6,  5,  9,  2,  1, 10, -1,
   2,  0,  8,  2,  8, 11, 11,  6,  5,  2, 11,  5,  2,  5, 10, -1,
  10,  2,  3,  3, 11,  6, 10,  3,  6,  6,  5, 10, -1, -1, -1, -1,
   8,  3,  2,  8,  2,  6,  6,  5,  9,  6,  9,  8, -1, -1, -1, -1,
   9,  0,  2,  2,  6,  5,  2,  5,  9, -1, -1, -1, -1, -1, -1, -1,
   8,  3,  2,  2,  6,  5,  2,  5,  1,  8,  2,  1,  1,  0,  8, -1,
   5,  1,  2,  2,  6,  5, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   8,  3,  1,  1, 10,  6,  6,  5,  9,  1,  6,  9,  1,  9,  8, -1,
   9,  0,  1,  1, 10,  6,  9,  1,  6,  6,  5,  9, -1, -1, -1, -1,
   3,  0,  8,  6,  5, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   6,  5, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  10,  5,  7,  7, 11, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8, 10,  5,  7,  7, 11, 10, -1, -1, -1, -1, -1, -1, -1,
   1,  0,  9, 10,  5,  7,  7, 11, 10, -1, -1, -1, -1, -1, -1, -1,
   9,  1,  3,  3,  8,  9, 10,  5,  7,  7, 11, 10, -1, -1, -1, -1,
   2,  1,  5, 11,  2,  5,  5,  7, 11, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8,  2,  1,  5, 11,  2,  5,  5,  7, 11, -1, -1, -1, -1,
   0,  9,  5,  2,  0,  5,  2,  5,  7,  2,  7, 11, -1, -1, -1, -1,
   2,  3,  8,  8,  9,  5,  8,  5,  7,  2,  8,  7,  2,  7, 11, -1,
   7,  3,  2,  7,  2, 10, 10,  5,  7, -1, -1, -1, -1, -1, -1, -1,
   2, 10,  5,  0,  2,  5,  0,  5,  7,  0,  7,  8, -1, -1, -1, -1,
   7,  3,  2,  7,  2, 10, 10,  5,  7,  1,  0,  9, -1, -1, -1, -1,
   9,  1,  2,  2, 10,  5,  9,  2,  5,  9,  5,  7,  7,  8,  9, -1,
   7,  3,  1,  1,  5,  7, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  1,  5,  8,  0,  5,  5,  7,  8, -1, -1, -1, -1, -1, -1, -1,
   7,  3,  0,  7,  0,  9,  9,  5,  7, -1, -1, -1, -1, -1, -1, -1,
   9,  5,  7,  7,  8,  9, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   4,  8, 11,  5,  4, 11,  5, 11, 10, -1, -1, -1, -1, -1, -1, -1,
   0,  3, 11,  4,  0, 11,  4, 11, 10, 10,  5,  4, -1, -1, -1, -1,
   1,  0,  9,  4,  8, 11,  5,  4, 11,  5, 11, 10, -1, -1, -1, -1,
   1,  3, 11,  1, 11, 10, 10,  5,  4,  1, 10,  4,  1,  4,  9, -1,
  11,  2,  1, 11,  1,  5,  5,  4,  8,  5,  8, 11, -1, -1, -1, -1,
   0,  3, 11, 11,  2,  1,  0, 11,  1,  4,  0,  1,  1,  5,  4, -1,
  11,  2,  0,  0,  9,  5,  5,  4,  8,  0,  5,  8,  0,  8, 11, -1,
   2,  3, 11,  5,  4,  9, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   8,  3,  2,  8,  2, 10,  8, 10,  5,  5,  4,  8, -1, -1, -1, -1,
   0,  2, 10,  0, 10,  5,  0,  5,  4, -1, -1, -1, -1, -1, -1, -1,
   8,  3,  2,  8,  2, 10,  8, 10,  5,  5,  4,  8,  1,  0,  9, -1,
   9,  1,  2,  2, 10,  5,  9,  2,  5,  5,  4,  9, -1, -1, -1, -1,
   8,  3,  1,  1,  5,  4,  1,  4,  8, -1, -1, -1, -1, -1, -1, -1,
   4,  0,  1,  1,  5,  4, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   8,  3,  0,  0,  9,  5,  8,  0,  5,  5,  4,  8, -1, -1, -1, -1,
   5,  4,  9, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   7, 11, 10,  4,  7, 10,  4, 10,  9, -1, -1, -1, -1, -1, -1, -1,
   0,  3,  8,  7, 11, 10,  4,  7, 10,  4, 10,  9, -1, -1, -1, -1,
  10,  1,  0, 10,  0,  4,  4,  7, 11,  4, 11, 10, -1, -1, -1, -1,
  10,  1,  3,  3,  8,  4,  4,  7, 11,  3,  4, 11,  3, 11, 10, -1,
  11,  2,  1, 11,  1,  9, 11,  9,  4,  4,  7, 11, -1, -1, -1, -1,
   0,  3,  8, 11,  2,  1, 11,  1,  9, 11,  9,  4,  4,  7, 11, -1,
  11,  2,  0,  0,  4,  7,  0,  7, 11, -1, -1, -1, -1, -1, -1, -1,
  11,  2,  3,  3,  8,  4, 11,  3,  4,  4,  7, 11, -1, -1, -1, -1,
   3,  2, 10,  7,  3, 10,  7, 10,  9,  9,  4,  7, -1, -1, -1, -1,
   0,  2, 10,  0, 10,  9,  9,  4,  7,  0,  9,  7,  0,  7,  8, -1,
   3,  2, 10, 10,  1,  0,  3, 10,  0,  7,  3,  0,  0,  4,  7, -1,
   1,  2, 10,  4,  7,  8, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   3,  1,  9,  3,  9,  4,  3,  4,  7, -1, -1, -1, -1, -1, -1, -1,
   8,  0,  1,  1,  9,  4,  8,  1,  4,  4,  7,  8, -1, -1, -1, -1,
   7,  3,  0,  0,  4,  7, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   4,  7,  8, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  10,  9,  8,  8, 11, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   3, 11, 10,  0,  3, 10,  0, 10,  9, -1, -1, -1, -1, -1, -1, -1,
   0,  8, 11,  1,  0, 11,  1, 11, 10, -1, -1, -1, -1, -1, -1, -1,
  10,  1,  3,  3, 11, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   1,  9,  8,  2,  1,  8,  2,  8, 11, -1, -1, -1, -1, -1, -1, -1,
   9,  0,  3,  3, 11,  2,  9,  3,  2,  2,  1,  9, -1, -1, -1, -1,
  11,  2,  0,  0,  8, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   2,  3, 11, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   2, 10,  9,  3,  2,  9,  3,  9,  8, -1, -1, -1, -1, -1, -1, -1,
   9,  0,  2,  2, 10,  9, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   8,  3,  2,  2, 10,  1,  8,  2,  1,  1,  0,  8, -1, -1, -1, -1,
   1,  2, 10, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   8,  3,  1,  1,  9,  8, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   0,  1,  9, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
   3,  0,  8, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
  -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1, -1,
];

const MC_EDGE_DX: StaticArray<i32> = [0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1, 0];
const MC_EDGE_DY: StaticArray<i32> = [0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 1, 1];
const MC_EDGE_DZ: StaticArray<i32> = [0, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 0];
const MC_EDGE_AXIS: StaticArray<i32> = [0, 1, 0, 1, 0, 1, 0, 1, 2, 2, 2, 2];

const MC_CORNER_DX: StaticArray<i32> = [0, 1, 1, 0, 0, 1, 1, 0];
const MC_CORNER_DY: StaticArray<i32> = [0, 0, 1, 1, 0, 0, 1, 1];
const MC_CORNER_DZ: StaticArray<i32> = [0, 0, 0, 0, 1, 1, 1, 1];

@inline
function growLinearBuffer(oldPtr: usize, oldBytes: usize, newBytes: usize): usize {
  const newPtr = atomicChunkAlloc(newBytes as u32) as usize;
  if (oldPtr != 0) {
    if (oldBytes > 0 && newPtr != 0) {
      memory.copy(newPtr, oldPtr, oldBytes);
    }
    atomicChunkFree(oldPtr);
  }
  return newPtr;
}

@inline
function sampleGrid(fieldPtr: usize, ny: i32, nz: i32, ix: i32, iy: i32, iz: i32): f64 {
  const idx = (<usize>((ix * ny + iy) * nz + iz)) << 3;
  return load<f64>(fieldPtr + idx);
}

@inline
function sampleGridGrad(
  fieldPtr: usize,
  nx: i32,
  ny: i32,
  nz: i32,
  ix: i32,
  iy: i32,
  iz: i32,
  spacingX: f64,
  spacingY: f64,
  spacingZ: f64,
  outPtr: usize,
): void {
  const xm = ix > 0 ? ix - 1 : 0;
  const xp = ix < nx - 1 ? ix + 1 : nx - 1;
  const ym = iy > 0 ? iy - 1 : 0;
  const yp = iy < ny - 1 ? iy + 1 : ny - 1;
  const zm = iz > 0 ? iz - 1 : 0;
  const zp = iz < nz - 1 ? iz + 1 : nz - 1;

  const gx = (sampleGrid(fieldPtr, ny, nz, xp, iy, iz) - sampleGrid(fieldPtr, ny, nz, xm, iy, iz)) / ((<f64>(xp - xm)) * spacingX);
  const gy = (sampleGrid(fieldPtr, ny, nz, ix, yp, iz) - sampleGrid(fieldPtr, ny, nz, ix, ym, iz)) / ((<f64>(yp - ym)) * spacingY);
  const gz = (sampleGrid(fieldPtr, ny, nz, ix, iy, zp) - sampleGrid(fieldPtr, ny, nz, ix, iy, zm)) / ((<f64>(zp - zm)) * spacingZ);

  store<f64>(outPtr + 0, gx);
  store<f64>(outPtr + 8, gy);
  store<f64>(outPtr + 16, gz);
}

@unmanaged
class MarchingCubesArena {
  vertsPtr: usize;
  normalsPtr: usize;
  vertLen: i32;
  vertCap: i32;

  idxPtr: usize;
  triLen: i32;
  triCap: i32;

  hasZeroGrad: bool;

  init(): void {
    this.vertCap = 256;
    this.vertLen = 0;
    this.vertsPtr = atomicChunkAlloc(((<usize>this.vertCap) * 24) as u32) as usize;
    this.normalsPtr = atomicChunkAlloc(((<usize>this.vertCap) * 24) as u32) as usize;

    this.triCap = 256;
    this.triLen = 0;
    this.idxPtr = atomicChunkAlloc(((<usize>this.triCap) * 12) as u32) as usize;

    this.hasZeroGrad = false;
  }

  dispose(): void {
    atomicChunkFree(this.vertsPtr);
    atomicChunkFree(this.normalsPtr);
    atomicChunkFree(this.idxPtr);
    this.vertsPtr = 0;
    this.normalsPtr = 0;
    this.idxPtr = 0;
  }

  @inline
  ensureVertCap(needed: i32): bool {
    if (needed <= this.vertCap) return true;
    let nextCap = this.vertCap > 0 ? this.vertCap : 256;
    while (nextCap < needed) nextCap *= 2;
    const oldBytes = (<usize>this.vertLen) * 24;
    const newBytes = (<usize>nextCap) * 24;
    this.vertsPtr = growLinearBuffer(this.vertsPtr, oldBytes, newBytes);
    this.normalsPtr = growLinearBuffer(this.normalsPtr, oldBytes, newBytes);
    this.vertCap = nextCap;
    return this.vertsPtr != 0 && this.normalsPtr != 0;
  }

  @inline
  ensureTriCap(needed: i32): bool {
    if (needed <= this.triCap) return true;
    let nextCap = this.triCap > 0 ? this.triCap : 256;
    while (nextCap < needed) nextCap *= 2;
    this.idxPtr = growLinearBuffer(this.idxPtr, (<usize>this.triLen) * 12, (<usize>nextCap) * 12);
    this.triCap = nextCap;
    return this.idxPtr != 0;
  }

  pushVertex(
    px: f64,
    py: f64,
    pz: f64,
    nx: f64,
    ny: f64,
    nz: f64,
  ): i32 {
    const idx = this.vertLen;
    if (!this.ensureVertCap(idx + 1)) return -1;
    const off = (<usize>idx) * 24;
    store<f64>(this.vertsPtr + off + 0, px);
    store<f64>(this.vertsPtr + off + 8, py);
    store<f64>(this.vertsPtr + off + 16, pz);
    store<f64>(this.normalsPtr + off + 0, nx);
    store<f64>(this.normalsPtr + off + 8, ny);
    store<f64>(this.normalsPtr + off + 16, nz);
    this.vertLen = idx + 1;
    return idx;
  }

  pushTriangle(v0: i32, v1: i32, v2: i32): bool {
    const idx = this.triLen;
    if (!this.ensureTriCap(idx + 1)) return false;
    const off = (<usize>idx) * 12;
    store<u32>(this.idxPtr + off + 0, v0 as u32);
    store<u32>(this.idxPtr + off + 4, v1 as u32);
    store<u32>(this.idxPtr + off + 8, v2 as u32);
    this.triLen = idx + 1;
    return true;
  }
}

/**
 * Extracts a watertight 3D iso-surface triangle mesh from a flat `f64` scalar field grid
 * `field[(ix * ny + iy) * nz + iz]` using 3D Marching Cubes (with Montani-Scateni disambiguation).
 *
 * Inside convention: `field < isoLevel` is interior; outward normals and CCW winding point toward
 * `field >= isoLevel`. Vertex positions are deduplicated across shared grid edges using O(ny * nz)
 * two-slice caching, and vertex normals are computed from central-difference SDF gradients
 * (with triangle face-normal fallback on flat-gradient regions).
 *
 * Allocates packed output buffers via `atomicChunkAlloc` and writes 20 bytes to `outMetaPtr`:
 *   - offset 0  (u32): `outVertsPtr`   (packed f64 `[x, y, z, ...]`, `numVerts * 24` bytes, 0 if empty)
 *   - offset 4  (u32): `outNormalsPtr` (packed f64 `[nx, ny, nz, ...]`, `numVerts * 24` bytes, 0 if empty)
 *   - offset 8  (u32): `outIdxPtr`     (packed u32 `[i0, i1, i2, ...]`, `numTris * 12` bytes, 0 if empty)
 *   - offset 12 (i32): `numVerts`
 *   - offset 16 (i32): `numTris`
 *
 * Returns `numTris` (>= 0) on success, or `-1` on invalid arguments / allocation failure.
 * Callers must free `outVertsPtr`, `outNormalsPtr`, and `outIdxPtr` via `cad_free_buffer` / `atomicChunkFree`.
 */
export function cad_marching_cubes_grid(
  fieldPtr: usize,
  nx: i32,
  ny: i32,
  nz: i32,
  isoLevel: f64,
  originX: f64,
  originY: f64,
  originZ: f64,
  spacingX: f64,
  spacingY: f64,
  spacingZ: f64,
  outMetaPtr: usize,
): i32 {
  if (outMetaPtr == 0) return -1;
  store<u32>(outMetaPtr + 0, 0);
  store<u32>(outMetaPtr + 4, 0);
  store<u32>(outMetaPtr + 8, 0);
  store<i32>(outMetaPtr + 12, 0);
  store<i32>(outMetaPtr + 16, 0);

  if (fieldPtr == 0 || nx < 2 || ny < 2 || nz < 2 || spacingX <= 0.0 || spacingY <= 0.0 || spacingZ <= 0.0) {
    return -1;
  }

  const sliceElems = (<usize>ny) * (<usize>nz) * 3;
  const sliceBytes = sliceElems << 2;
  let sliceCurr = atomicChunkAlloc(sliceBytes as u32) as usize;
  let sliceNext = atomicChunkAlloc(sliceBytes as u32) as usize;
  const workScratch = atomicChunkAlloc(128) as usize;
  const arenaPtr = atomicChunkAlloc(offsetof<MarchingCubesArena>() as u32) as usize;

  if (sliceCurr == 0 || sliceNext == 0 || workScratch == 0 || arenaPtr == 0) {
    atomicChunkFree(sliceCurr);
    atomicChunkFree(sliceNext);
    atomicChunkFree(workScratch);
    atomicChunkFree(arenaPtr);
    return -1;
  }

  memory.fill(sliceCurr, 0xff, sliceBytes);
  memory.fill(sliceNext, 0xff, sliceBytes);

  const arena = changetype<MarchingCubesArena>(arenaPtr);
  arena.init();
  if (arena.vertsPtr == 0 || arena.normalsPtr == 0 || arena.idxPtr == 0) {
    arena.dispose();
    atomicChunkFree(sliceCurr);
    atomicChunkFree(sliceNext);
    atomicChunkFree(workScratch);
    atomicChunkFree(arenaPtr);
    return -1;
  }

  const cornerValsPtr = workScratch; // 8 * 8 = 64 bytes
  const grad0Ptr = workScratch + 64; // 3 * 8 = 24 bytes
  const grad1Ptr = workScratch + 88; // 3 * 8 = 24 bytes
  const edgeVerts = new StaticArray<i32>(12);

  let failed = false;

  for (let ix: i32 = 0; ix < nx - 1 && !failed; ix++) {
    for (let iy: i32 = 0; iy < ny - 1 && !failed; iy++) {
      for (let iz: i32 = 0; iz < nz - 1 && !failed; iz++) {
        let cubeIndex: i32 = 0;
        for (let c: i32 = 0; c < 8; c++) {
          const cx = ix + unchecked(MC_CORNER_DX[c]);
          const cy = iy + unchecked(MC_CORNER_DY[c]);
          const cz = iz + unchecked(MC_CORNER_DZ[c]);
          const val = sampleGrid(fieldPtr, ny, nz, cx, cy, cz);
          store<f64>(cornerValsPtr + ((<usize>c) << 3), val);
          if (val < isoLevel) {
            cubeIndex |= 1 << c;
          }
        }

        const edgeMask = unchecked(MC_EDGE_TABLE[cubeIndex]);
        if (edgeMask == 0) continue;

        for (let e: i32 = 0; e < 12; e++) {
          if ((edgeMask & (1 << e)) == 0) continue;

          const dx = unchecked(MC_EDGE_DX[e]);
          const dy = unchecked(MC_EDGE_DY[e]);
          const dz = unchecked(MC_EDGE_DZ[e]);
          const axis = unchecked(MC_EDGE_AXIS[e]);

          const gy = iy + dy;
          const gz = iz + dz;
          const slicePtr = dx == 0 ? sliceCurr : sliceNext;
          const slotOffset = (<usize>((gy * nz + gz) * 3 + axis)) << 2;
          let vIdx = load<i32>(slicePtr + slotOffset);

          if (vIdx < 0) {
            const gx0 = ix + dx;
            const gx1 = gx0 + (axis == 0 ? 1 : 0);
            const gy1 = gy + (axis == 1 ? 1 : 0);
            const gz1 = gz + (axis == 2 ? 1 : 0);

            const v0 = sampleGrid(fieldPtr, ny, nz, gx0, gy, gz);
            const v1 = sampleGrid(fieldPtr, ny, nz, gx1, gy1, gz1);
            const denom = v1 - v0;
            let t: f64 = 0.5;
            if (Math.abs(denom) > 1e-12) {
              t = (isoLevel - v0) / denom;
              if (t < 0.0) t = 0.0;
              else if (t > 1.0) t = 1.0;
            }

            const px = originX + ((<f64>gx0) + t * (<f64>(gx1 - gx0))) * spacingX;
            const py = originY + ((<f64>gy) + t * (<f64>(gy1 - gy))) * spacingY;
            const pz = originZ + ((<f64>gz) + t * (<f64>(gz1 - gz))) * spacingZ;

            sampleGridGrad(fieldPtr, nx, ny, nz, gx0, gy, gz, spacingX, spacingY, spacingZ, grad0Ptr);
            sampleGridGrad(fieldPtr, nx, ny, nz, gx1, gy1, gz1, spacingX, spacingY, spacingZ, grad1Ptr);

            const omt = 1.0 - t;
            let gnx = omt * load<f64>(grad0Ptr + 0) + t * load<f64>(grad1Ptr + 0);
            let gny = omt * load<f64>(grad0Ptr + 8) + t * load<f64>(grad1Ptr + 8);
            let gnz = omt * load<f64>(grad0Ptr + 16) + t * load<f64>(grad1Ptr + 16);
            const gLen = Math.sqrt(gnx * gnx + gny * gny + gnz * gnz);
            if (gLen > 1e-12) {
              const invLen = 1.0 / gLen;
              gnx *= invLen;
              gny *= invLen;
              gnz *= invLen;
            } else {
              gnx = 0.0;
              gny = 0.0;
              gnz = 0.0;
              arena.hasZeroGrad = true;
            }

            vIdx = arena.pushVertex(px, py, pz, gnx, gny, gnz);
            if (vIdx < 0) {
              failed = true;
              break;
            }
            store<i32>(slicePtr + slotOffset, vIdx);
          }

          unchecked((edgeVerts[e] = vIdx));
        }

        if (failed) break;

        const triBase = cubeIndex << 4;
        for (let t: i32 = 0; t < 15; t += 3) {
          const e0 = unchecked(MC_TRI_TABLE[triBase + t]);
          if (e0 < 0) break;
          const e1 = unchecked(MC_TRI_TABLE[triBase + t + 1]);
          const e2 = unchecked(MC_TRI_TABLE[triBase + t + 2]);
          if (
            !arena.pushTriangle(
              unchecked(edgeVerts[e0]),
              unchecked(edgeVerts[e1]),
              unchecked(edgeVerts[e2]),
            )
          ) {
            failed = true;
            break;
          }
        }
      }
    }

    const tmp = sliceCurr;
    sliceCurr = sliceNext;
    sliceNext = tmp;
    memory.fill(sliceNext, 0xff, sliceBytes);
  }

  atomicChunkFree(sliceCurr);
  atomicChunkFree(sliceNext);
  atomicChunkFree(workScratch);

  if (failed) {
    arena.dispose();
    atomicChunkFree(arenaPtr);
    return -1;
  }

  const numVerts = arena.vertLen;
  const numTris = arena.triLen;

  if (numTris <= 0 || numVerts <= 0) {
    arena.dispose();
    atomicChunkFree(arenaPtr);
    return 0;
  }

  // Fallback for any vertex whose grid gradient vanished: accumulate incident face normals
  if (arena.hasZeroGrad) {
    const zeroFlags = atomicChunkAlloc(numVerts as u32) as usize;
    if (zeroFlags != 0) {
      for (let v: i32 = 0; v < numVerts; v++) {
        const nOff = (<usize>v) * 24;
        const n0 = load<f64>(arena.normalsPtr + nOff + 0);
        const n1 = load<f64>(arena.normalsPtr + nOff + 8);
        const n2 = load<f64>(arena.normalsPtr + nOff + 16);
        if (n0 * n0 + n1 * n1 + n2 * n2 <= 1e-24) {
          store<u8>(zeroFlags + (<usize>v), 1);
        }
      }
      for (let t: i32 = 0; t < numTris; t++) {
        const tOff = (<usize>t) * 12;
        const i0 = load<u32>(arena.idxPtr + tOff + 0) as i32;
        const i1 = load<u32>(arena.idxPtr + tOff + 4) as i32;
        const i2 = load<u32>(arena.idxPtr + tOff + 8) as i32;
        const z0 = load<u8>(zeroFlags + (<usize>i0));
        const z1 = load<u8>(zeroFlags + (<usize>i1));
        const z2 = load<u8>(zeroFlags + (<usize>i2));
        if ((z0 | z1 | z2) == 0) continue;

        const p0 = arena.vertsPtr + (<usize>i0) * 24;
        const p1 = arena.vertsPtr + (<usize>i1) * 24;
        const p2 = arena.vertsPtr + (<usize>i2) * 24;
        const ux = load<f64>(p1 + 0) - load<f64>(p0 + 0);
        const uy = load<f64>(p1 + 8) - load<f64>(p0 + 8);
        const uz = load<f64>(p1 + 16) - load<f64>(p0 + 16);
        const vx = load<f64>(p2 + 0) - load<f64>(p0 + 0);
        const vy = load<f64>(p2 + 8) - load<f64>(p0 + 8);
        const vz = load<f64>(p2 + 16) - load<f64>(p0 + 16);
        const fnx = uy * vz - uz * vy;
        const fny = uz * vx - ux * vz;
        const fnz = ux * vy - uy * vx;

        if (z0 != 0) {
          const nOff = arena.normalsPtr + (<usize>i0) * 24;
          store<f64>(nOff + 0, load<f64>(nOff + 0) + fnx);
          store<f64>(nOff + 8, load<f64>(nOff + 8) + fny);
          store<f64>(nOff + 16, load<f64>(nOff + 16) + fnz);
        }
        if (z1 != 0) {
          const nOff = arena.normalsPtr + (<usize>i1) * 24;
          store<f64>(nOff + 0, load<f64>(nOff + 0) + fnx);
          store<f64>(nOff + 8, load<f64>(nOff + 8) + fny);
          store<f64>(nOff + 16, load<f64>(nOff + 16) + fnz);
        }
        if (z2 != 0) {
          const nOff = arena.normalsPtr + (<usize>i2) * 24;
          store<f64>(nOff + 0, load<f64>(nOff + 0) + fnx);
          store<f64>(nOff + 8, load<f64>(nOff + 8) + fny);
          store<f64>(nOff + 16, load<f64>(nOff + 16) + fnz);
        }
      }
      for (let v: i32 = 0; v < numVerts; v++) {
        if (load<u8>(zeroFlags + (<usize>v)) == 0) continue;
        const nOff = arena.normalsPtr + (<usize>v) * 24;
        const n0 = load<f64>(nOff + 0);
        const n1 = load<f64>(nOff + 8);
        const n2 = load<f64>(nOff + 16);
        const len = Math.sqrt(n0 * n0 + n1 * n1 + n2 * n2);
        if (len > 1e-12) {
          const inv = 1.0 / len;
          store<f64>(nOff + 0, n0 * inv);
          store<f64>(nOff + 8, n1 * inv);
          store<f64>(nOff + 16, n2 * inv);
        } else {
          store<f64>(nOff + 2, 1.0);
        }
      }
      atomicChunkFree(zeroFlags);
    }
  }

  // Shrink buffers to exact output size
  let outVertsPtr = arena.vertsPtr;
  let outNormalsPtr = arena.normalsPtr;
  let outIdxPtr = arena.idxPtr;

  if (numVerts < arena.vertCap) {
    const exactVertBytes = (<usize>numVerts) * 24;
    outVertsPtr = growLinearBuffer(outVertsPtr, exactVertBytes, exactVertBytes);
    outNormalsPtr = growLinearBuffer(outNormalsPtr, exactVertBytes, exactVertBytes);
  }
  if (numTris < arena.triCap) {
    const exactIdxBytes = (<usize>numTris) * 12;
    outIdxPtr = growLinearBuffer(outIdxPtr, exactIdxBytes, exactIdxBytes);
  }

  atomicChunkFree(arenaPtr);

  store<u32>(outMetaPtr + 0, outVertsPtr as u32);
  store<u32>(outMetaPtr + 4, outNormalsPtr as u32);
  store<u32>(outMetaPtr + 8, outIdxPtr as u32);
  store<i32>(outMetaPtr + 12, numVerts);
  store<i32>(outMetaPtr + 16, numTris);
  return numTris;
}

// ─────────────────────────────────────────────────────────────────────────────
// Dynamic Trajectory Clearance Sweep with Thermal Expansion Margins
// ─────────────────────────────────────────────────────────────────────────────

@inline
function resolveTrajectoryClearanceConstraint(
  partA: i32,
  partB: i32,
  constraintsPtr: usize,
  numConstraints: i32,
  defaultMinClearance: f64,
): f64 {
  let bestPriority: i32 = 0;
  let bestClearance: f64 = defaultMinClearance;
  if (constraintsPtr == 0 || numConstraints <= 0) return bestClearance;

  for (let c: i32 = 0; c < numConstraints; c++) {
    const cBase = constraintsPtr + ((<usize>c) << 4);
    const ca = load<i32>(cBase + 0);
    const cb = load<i32>(cBase + 4);
    const req = load<f64>(cBase + 8);

    if (ca >= 0 && cb >= 0) {
      if ((ca == partA && cb == partB) || (ca == partB && cb == partA)) {
        if (bestPriority < 3) {
          bestPriority = 3;
          bestClearance = req;
        }
      }
    } else if (ca >= 0 && cb < 0) {
      if (ca == partA || ca == partB) {
        if (bestPriority < 2) {
          bestPriority = 2;
          bestClearance = req;
        }
      }
    } else if (ca < 0 && cb >= 0) {
      if (cb == partA || cb == partB) {
        if (bestPriority < 2) {
          bestPriority = 2;
          bestClearance = req;
        }
      }
    } else {
      if (bestPriority < 1) {
        bestPriority = 1;
        bestClearance = req;
      }
    }
  }
  return bestClearance;
}

@inline
function transformAabbAndExpand(
  localAabbPtr: usize,
  matPtr: usize,
  thermalMargin: f64,
  outAabbPtr: usize,
): void {
  const minX = load<f64>(localAabbPtr + 0);
  const minY = load<f64>(localAabbPtr + 8);
  const minZ = load<f64>(localAabbPtr + 16);
  const maxX = load<f64>(localAabbPtr + 24);
  const maxY = load<f64>(localAabbPtr + 32);
  const maxZ = load<f64>(localAabbPtr + 40);

  // Column-major 4x4 affine matrix:
  // col0: 0,1,2; col1: 4,5,6; col2: 8,9,10; col3 (translation): 12,13,14
  const m00 = load<f64>(matPtr + 0);
  const m10 = load<f64>(matPtr + 8);
  const m20 = load<f64>(matPtr + 16);

  const m01 = load<f64>(matPtr + 32);
  const m11 = load<f64>(matPtr + 40);
  const m21 = load<f64>(matPtr + 48);

  const m02 = load<f64>(matPtr + 64);
  const m12 = load<f64>(matPtr + 72);
  const m22 = load<f64>(matPtr + 80);

  const tx = load<f64>(matPtr + 96);
  const ty = load<f64>(matPtr + 104);
  const tz = load<f64>(matPtr + 112);

  let outMinX = tx;
  let outMaxX = tx;
  const ax0 = m00 * minX, bx0 = m00 * maxX;
  outMinX += ax0 < bx0 ? ax0 : bx0;
  outMaxX += ax0 < bx0 ? bx0 : ax0;
  const ax1 = m01 * minY, bx1 = m01 * maxY;
  outMinX += ax1 < bx1 ? ax1 : bx1;
  outMaxX += ax1 < bx1 ? bx1 : ax1;
  const ax2 = m02 * minZ, bx2 = m02 * maxZ;
  outMinX += ax2 < bx2 ? ax2 : bx2;
  outMaxX += ax2 < bx2 ? bx2 : ax2;

  let outMinY = ty;
  let outMaxY = ty;
  const ay0 = m10 * minX, by0 = m10 * maxX;
  outMinY += ay0 < by0 ? ay0 : by0;
  outMaxY += ay0 < by0 ? by0 : ay0;
  const ay1 = m11 * minY, by1 = m11 * maxY;
  outMinY += ay1 < by1 ? ay1 : by1;
  outMaxY += ay1 < by1 ? by1 : ay1;
  const ay2 = m12 * minZ, by2 = m12 * maxZ;
  outMinY += ay2 < by2 ? ay2 : by2;
  outMaxY += ay2 < by2 ? by2 : ay2;

  let outMinZ = tz;
  let outMaxZ = tz;
  const az0 = m20 * minX, bz0 = m20 * maxX;
  outMinZ += az0 < bz0 ? az0 : bz0;
  outMaxZ += az0 < bz0 ? bz0 : az0;
  const az1 = m21 * minY, bz1 = m21 * maxY;
  outMinZ += az1 < bz1 ? az1 : bz1;
  outMaxZ += az1 < bz1 ? bz1 : az1;
  const az2 = m22 * minZ, bz2 = m22 * maxZ;
  outMinZ += az2 < bz2 ? az2 : bz2;
  outMaxZ += az2 < bz2 ? bz2 : az2;

  const pad = thermalMargin > 0.0 ? thermalMargin : 0.0;
  store<f64>(outAabbPtr + 0, outMinX - pad);
  store<f64>(outAabbPtr + 8, outMinY - pad);
  store<f64>(outAabbPtr + 16, outMinZ - pad);
  store<f64>(outAabbPtr + 24, outMaxX + pad);
  store<f64>(outAabbPtr + 32, outMaxY + pad);
  store<f64>(outAabbPtr + 40, outMaxZ + pad);
}

@inline
function transformMeshTriangles(
  srcTrisPtr: usize,
  numTris: i32,
  matPtr: usize,
  dstTrisPtr: usize,
): void {
  const m00 = load<f64>(matPtr + 0);
  const m10 = load<f64>(matPtr + 8);
  const m20 = load<f64>(matPtr + 16);

  const m01 = load<f64>(matPtr + 32);
  const m11 = load<f64>(matPtr + 40);
  const m21 = load<f64>(matPtr + 48);

  const m02 = load<f64>(matPtr + 64);
  const m12 = load<f64>(matPtr + 72);
  const m22 = load<f64>(matPtr + 80);

  const tx = load<f64>(matPtr + 96);
  const ty = load<f64>(matPtr + 104);
  const tz = load<f64>(matPtr + 112);

  const numVerts = numTris * 3;
  for (let v: i32 = 0; v < numVerts; v++) {
    const off = (<usize>v) * 24;
    const x = load<f64>(srcTrisPtr + off + 0);
    const y = load<f64>(srcTrisPtr + off + 8);
    const z = load<f64>(srcTrisPtr + off + 16);

    store<f64>(dstTrisPtr + off + 0, m00 * x + m01 * y + m02 * z + tx);
    store<f64>(dstTrisPtr + off + 8, m10 * x + m11 * y + m12 * z + ty);
    store<f64>(dstTrisPtr + off + 16, m20 * x + m21 * y + m22 * z + tz);
  }
}

/**
 * Sweeps articulated 4x4 column-major part transforms `[numSteps * numParts * 16]` and thermal
 * expansion margins against `cad_aabb_distance` (broadphase) and `cad_mesh_pair_min_clearance`
 * (narrowphase) across all time steps in a single WebAssembly call.
 *
 * `partsMetaPtr`: array of `numParts` entries, 64 bytes each (matching `cad_assembly_clearance_sweep`):
 *   - 0..47  (6 f64s): local-space base AABB `[minX, minY, minZ, maxX, maxY, maxZ]`
 *   - 48..51 (u32):    `trisPtr` (pointer to `numTris * 9` f64s in local space; 0 for AABB-only)
 *   - 52..55 (i32):    `numTris` (<= 0 for AABB-only)
 *   - 56..59 (i32):    `partId` (optional caller identifier)
 *   - 60..63 (i32):    `flags` (reserved)
 *
 * `transformsPtr`: `[numSteps * numParts * 16]` packed `f64`s (column-major 4x4 matrices).
 *   Matrix for step `s`, part `p` is at element offset `(s * numParts + p) * 16`.
 *
 * `thermalMarginsPtr`: optional (`0` = zero thermal expansion) radial expansion margins (`f64`s):
 *   - `thermalMarginsMode == 0`: `[numParts]` f64s (constant per-part thermal margin)
 *   - `thermalMarginsMode == 1`: `[numSteps * numParts]` f64s (per-step, per-part thermal margin)
 *
 * `constraintsPtr`: array of `numConstraints` entries, 16 bytes each:
 *   - 0..3 (i32): `partA` index (or -1 for wildcard)
 *   - 4..7 (i32): `partB` index (or -1 for wildcard)
 *   - 8..15 (f64): `minClearance`
 *
 * `outStepHistoryPtr`: optional (`0` to skip), pre-allocated `numSteps * 32` bytes:
 *   - 0..3   (i32): `worstPartA`
 *   - 4..7   (i32): `worstPartB`
 *   - 8..11  (i32): `stepStatus` (`0 = ok`, `1 = collision`, `2 = clearance_violation`)
 *   - 12..15 (i32): `stepViolations`
 *   - 16..23 (f64): `minDistance`
 *   - 24..31 (f64): `worstMargin`
 *
 * `outSummaryPtr`: optional (`0` to skip), pre-allocated 32 bytes:
 *   - 0..3   (i32): `totalViolations`
 *   - 4..7   (i32): `worstStep`
 *   - 8..11  (i32): `worstPartA`
 *   - 12..15 (i32): `worstPartB`
 *   - 16..23 (f64): `globalWorstMargin`
 *   - 24..31 (f64): `globalMinDistance`
 *
 * Returns total violating `(step, pair)` instances (`>= 0`), or `-1` on invalid arguments.
 */
export function cad_dynamic_clearance_trajectory(
  partsMetaPtr: usize,
  numParts: i32,
  numSteps: i32,
  transformsPtr: usize,
  thermalMarginsPtr: usize,
  thermalMarginsMode: i32,
  constraintsPtr: usize,
  numConstraints: i32,
  defaultMinClearance: f64,
  outStepHistoryPtr: usize,
  outSummaryPtr: usize,
): i32 {
  if (numParts < 2 || numSteps <= 0 || partsMetaPtr == 0 || transformsPtr == 0) {
    if (outSummaryPtr != 0) {
      store<i32>(outSummaryPtr + 0, 0);
      store<i32>(outSummaryPtr + 4, -1);
      store<i32>(outSummaryPtr + 8, -1);
      store<i32>(outSummaryPtr + 12, -1);
      store<f64>(outSummaryPtr + 16, 0.0);
      store<f64>(outSummaryPtr + 24, 0.0);
    }
    return -1;
  }

  const numPairs = (numParts * (numParts - 1)) >> 1;
  const worldAabbsPtr = atomicChunkAlloc(((<usize>numParts) * 48) as u32) as usize;
  const worldTrisPtrs = atomicChunkAlloc(((<usize>numParts) << 2) as u32) as usize;
  const transformedFlags = atomicChunkAlloc(numParts as u32) as usize;
  const pairReqPtr = atomicChunkAlloc(((<usize>numPairs) << 3) as u32) as usize;

  if (worldAabbsPtr == 0 || worldTrisPtrs == 0 || transformedFlags == 0 || pairReqPtr == 0) {
    atomicChunkFree(worldAabbsPtr);
    atomicChunkFree(worldTrisPtrs);
    atomicChunkFree(transformedFlags);
    atomicChunkFree(pairReqPtr);
    return -1;
  }

  // Pre-allocate transformed triangle scratch buffers only for mesh-backed parts
  let allocFailed = false;
  for (let p: i32 = 0; p < numParts; p++) {
    const pMeta = partsMetaPtr + ((<usize>p) << 6);
    const trisPtr = load<u32>(pMeta + 48) as usize;
    const numTris = load<i32>(pMeta + 52);
    if (trisPtr != 0 && numTris > 0) {
      const bufPtr = atomicChunkAlloc(((<usize>numTris) * 72) as u32);
      if (bufPtr == 0) {
        allocFailed = true;
        break;
      }
      store<u32>(worldTrisPtrs + ((<usize>p) << 2), bufPtr);
    }
  }

  if (allocFailed) {
    for (let p: i32 = 0; p < numParts; p++) {
      atomicChunkFree(load<u32>(worldTrisPtrs + ((<usize>p) << 2)) as usize);
    }
    atomicChunkFree(worldAabbsPtr);
    atomicChunkFree(worldTrisPtrs);
    atomicChunkFree(transformedFlags);
    atomicChunkFree(pairReqPtr);
    return -1;
  }

  // Precompute required clearance per unordered pair
  let pCursor: i32 = 0;
  for (let i: i32 = 0; i < numParts; i++) {
    for (let j: i32 = i + 1; j < numParts; j++) {
      const req = resolveTrajectoryClearanceConstraint(i, j, constraintsPtr, numConstraints, defaultMinClearance);
      store<f64>(pairReqPtr + ((<usize>pCursor) << 3), req);
      pCursor++;
    }
  }

  let totalViolations: i32 = 0;
  let globalWorstMargin: f64 = Infinity;
  let globalMinDistance: f64 = Infinity;
  let globalWorstStep: i32 = -1;
  let globalWorstA: i32 = -1;
  let globalWorstB: i32 = -1;

  for (let s: i32 = 0; s < numSteps; s++) {
    memory.fill(transformedFlags, 0, numParts as usize);

    // Transform all part AABBs for step `s` and expand by thermal margins
    for (let p: i32 = 0; p < numParts; p++) {
      const pMeta = partsMetaPtr + ((<usize>p) << 6);
      const matOff = ((<usize>(s * numParts + p)) * 16) << 3;
      const matPtr = transformsPtr + matOff;

      let margin: f64 = 0.0;
      if (thermalMarginsPtr != 0) {
        const mIdx = thermalMarginsMode == 1 ? s * numParts + p : p;
        margin = load<f64>(thermalMarginsPtr + ((<usize>mIdx) << 3));
        if (margin < 0.0) margin = 0.0;
      }

      const dstAabb = worldAabbsPtr + (<usize>p) * 48;
      transformAabbAndExpand(pMeta, matPtr, margin, dstAabb);
    }

    let stepMinDist: f64 = Infinity;
    let stepWorstMargin: f64 = Infinity;
    let stepWorstA: i32 = -1;
    let stepWorstB: i32 = -1;
    let stepStatus: i32 = 0;
    let stepViolations: i32 = 0;

    let pairIdx: i32 = 0;
    for (let i: i32 = 0; i < numParts; i++) {
      const aabbA = worldAabbsPtr + (<usize>i) * 48;
      const metaA = partsMetaPtr + ((<usize>i) << 6);
      const trisAPtr = load<u32>(metaA + 48) as usize;
      const numTrisA = load<i32>(metaA + 52);

      let marginA: f64 = 0.0;
      if (thermalMarginsPtr != 0) {
        const mIdxA = thermalMarginsMode == 1 ? s * numParts + i : i;
        marginA = load<f64>(thermalMarginsPtr + ((<usize>mIdxA) << 3));
        if (marginA < 0.0) marginA = 0.0;
      }

      for (let j: i32 = i + 1; j < numParts; j++) {
        const aabbB = worldAabbsPtr + (<usize>j) * 48;
        const metaB = partsMetaPtr + ((<usize>j) << 6);
        const trisBPtr = load<u32>(metaB + 48) as usize;
        const numTrisB = load<i32>(metaB + 52);

        let marginB: f64 = 0.0;
        if (thermalMarginsPtr != 0) {
          const mIdxB = thermalMarginsMode == 1 ? s * numParts + j : j;
          marginB = load<f64>(thermalMarginsPtr + ((<usize>mIdxB) << 3));
          if (marginB < 0.0) marginB = 0.0;
        }

        const reqClearance = load<f64>(pairReqPtr + ((<usize>pairIdx) << 3));
        pairIdx++;

        const aabbDist = cad_aabb_distance(aabbA, aabbB);
        let dist: f64 = aabbDist;
        let status: i32 = 0;

        if (aabbDist >= 0.0 && aabbDist >= reqClearance) {
          // Broadphase pruned: thermal-inflated AABBs already satisfy required clearance
          status = 0;
        } else if (trisAPtr != 0 && numTrisA > 0 && trisBPtr != 0 && numTrisB > 0) {
          const wTrisA = load<u32>(worldTrisPtrs + ((<usize>i) << 2)) as usize;
          if (load<u8>(transformedFlags + (<usize>i)) == 0) {
            const matA = transformsPtr + (((<usize>(s * numParts + i)) * 16) << 3);
            transformMeshTriangles(trisAPtr, numTrisA, matA, wTrisA);
            store<u8>(transformedFlags + (<usize>i), 1);
          }
          const wTrisB = load<u32>(worldTrisPtrs + ((<usize>j) << 2)) as usize;
          if (load<u8>(transformedFlags + (<usize>j)) == 0) {
            const matB = transformsPtr + (((<usize>(s * numParts + j)) * 16) << 3);
            transformMeshTriangles(trisBPtr, numTrisB, matB, wTrisB);
            store<u8>(transformedFlags + (<usize>j), 1);
          }

          const meshDist = cad_mesh_pair_min_clearance(numTrisA, wTrisA, numTrisB, wTrisB, 0.0);
          const thermalSum = marginA + marginB;
          if (meshDist <= 1e-9) {
            if (aabbDist < -1e-9 || thermalSum > 1e-9) {
              dist = thermalSum > 0.0 ? -thermalSum : 0.0;
              status = 1;
            } else {
              dist = 0.0;
              status = reqClearance > 0.0 ? 2 : 0;
            }
          } else {
            dist = meshDist - thermalSum;
            if (dist < 0.0) {
              status = 1;
            } else if (dist < reqClearance) {
              status = 2;
            } else {
              status = 0;
            }
          }
        } else {
          if (aabbDist < 0.0) status = 1;
          else if (aabbDist < reqClearance) status = 2;
          else status = 0;
        }

        const margin = dist - reqClearance;
        if (dist < stepMinDist) {
          stepMinDist = dist;
        }
        if (margin < stepWorstMargin) {
          stepWorstMargin = margin;
          stepWorstA = i;
          stepWorstB = j;
        }
        if (status != 0) {
          stepViolations++;
          totalViolations++;
          if (status == 1 || stepStatus == 0) {
            stepStatus = status;
          }
        }
      }
    }

    if (stepMinDist < globalMinDistance) {
      globalMinDistance = stepMinDist;
    }
    if (stepWorstMargin < globalWorstMargin) {
      globalWorstMargin = stepWorstMargin;
      globalWorstStep = s;
      globalWorstA = stepWorstA;
      globalWorstB = stepWorstB;
    }

    if (outStepHistoryPtr != 0) {
      const hBase = outStepHistoryPtr + ((<usize>s) << 5); // * 32
      store<i32>(hBase + 0, stepWorstA);
      store<i32>(hBase + 4, stepWorstB);
      store<i32>(hBase + 8, stepStatus);
      store<i32>(hBase + 12, stepViolations);
      store<f64>(hBase + 16, stepMinDist);
      store<f64>(hBase + 24, stepWorstMargin);
    }
  }

  if (outSummaryPtr != 0) {
    store<i32>(outSummaryPtr + 0, totalViolations);
    store<i32>(outSummaryPtr + 4, globalWorstStep);
    store<i32>(outSummaryPtr + 8, globalWorstA);
    store<i32>(outSummaryPtr + 12, globalWorstB);
    store<f64>(outSummaryPtr + 16, globalWorstMargin);
    store<f64>(outSummaryPtr + 24, globalMinDistance);
  }

  for (let p: i32 = 0; p < numParts; p++) {
    atomicChunkFree(load<u32>(worldTrisPtrs + ((<usize>p) << 2)) as usize);
  }
  atomicChunkFree(worldAabbsPtr);
  atomicChunkFree(worldTrisPtrs);
  atomicChunkFree(transformedFlags);
  atomicChunkFree(pairReqPtr);

  return totalViolations;
}

// ─────────────────────────────────────────────────────────────────────────────
// Constrained FABRIK Inverse Kinematics Solver
// ─────────────────────────────────────────────────────────────────────────────

@inline
function dist3(ax: f64, ay: f64, az: f64, bx: f64, by: f64, bz: f64): f64 {
  const dx = ax - bx;
  const dy = ay - by;
  const dz = az - bz;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}

@inline
function constrainDirectionConeHinge(
  dxIn: f64,
  dyIn: f64,
  dzIn: f64,
  rx: f64,
  ry: f64,
  rz: f64,
  hasHinge: bool,
  hx: f64,
  hy: f64,
  hz: f64,
  hasCone: bool,
  maxConeAngleRad: f64,
  outDirPtr: usize,
): void {
  let dx = dxIn;
  let dy = dyIn;
  let dz = dzIn;

  if (hasHinge) {
    const dotH = dx * hx + dy * hy + dz * hz;
    dx -= dotH * hx;
    dy -= dotH * hy;
    dz -= dotH * hz;
    const pLen = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (pLen > 1e-9) {
      const invP = 1.0 / pLen;
      dx *= invP;
      dy *= invP;
      dz *= invP;
    } else {
      dx = rx;
      dy = ry;
      dz = rz;
    }
  }

  if (hasCone) {
    let maxAngle = maxConeAngleRad;
    if (maxAngle < 1e-4) maxAngle = 1e-4;
    else if (maxAngle > Math.PI) maxAngle = Math.PI;

    let dotR = dx * rx + dy * ry + dz * rz;
    if (dotR < -1.0) dotR = -1.0;
    else if (dotR > 1.0) dotR = 1.0;

    const angle = Math.acos(dotR);
    if (angle > maxAngle) {
      let tx = dx - dotR * rx;
      let ty = dy - dotR * ry;
      let tz = dz - dotR * rz;
      let tLen = Math.sqrt(tx * tx + ty * ty + tz * tz);
      if (tLen < 1e-9) {
        const ax: f64 = Math.abs(rx) < 0.9 ? 1.0 : 0.0;
        const ay: f64 = Math.abs(rx) < 0.9 ? 0.0 : 1.0;
        tx = -rz * ay;
        ty = rz * ax;
        tz = rx * ay - ry * ax;
        tLen = Math.sqrt(tx * tx + ty * ty + tz * tz);
        if (tLen < 1e-12) tLen = 1.0;
      }
      const invT = 1.0 / tLen;
      tx *= invT;
      ty *= invT;
      tz *= invT;

      const c = Math.cos(maxAngle);
      const s = Math.sin(maxAngle);
      dx = rx * c + tx * s;
      dy = ry * c + ty * s;
      dz = rz * c + tz * s;
      const dLen = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (dLen > 1e-12) {
        const invD = 1.0 / dLen;
        dx *= invD;
        dy *= invD;
        dz *= invD;
      } else {
        dx = rx;
        dy = ry;
        dz = rz;
      }
    }
  }

  store<f64>(outDirPtr + 0, dx);
  store<f64>(outDirPtr + 8, dy);
  store<f64>(outDirPtr + 16, dz);
}

/**
 * Constrained FABRIK (Forward And Backward Reaching Inverse Kinematics) solver for 3D serial
 * kinematic chains in WebAssembly linear memory, supporting per-joint cone angular limits and
 * optional planar hinge axis constraints.
 *
 * `jointsPtr`: in-place packed `f64` array of `numJoints * 3` coordinates (`[x0,y0,z0, ...]`,
 *   `numJoints * 24` bytes). On input: initial joint positions; on output: solved joint positions.
 * `targetPtr`: packed `f64` target `[tx, ty, tz]` (24 bytes).
 * `coneLimitsPtr`: optional (`0` = unconstrained) `(numJoints - 1)` `f64`s (`maxConeAngleRad` in
 *   `[0, PI)` for joint `i` constraining bone `i -> i+1`; `< 0` or `>= PI` disables cone clamping).
 * `hingeAxesPtr`: optional (`0` = no hinges) `(numJoints - 1) * 3` `f64`s (`[hx, hy, hz, ...]`;
 *   zero vector `[0, 0, 0]` disables hinge projection for that joint).
 * `rootDirPtr`: optional (`0` = initial bone `0 -> 1` direction) 3 `f64`s `[rx, ry, rz]`.
 * `tolerance`: convergence threshold (`<= 0` falls back to `1e-4`).
 * `maxIterations`: maximum FABRIK sweeps (`<= 0` evaluates initial residual with 0 iterations).
 * `outResultPtr`: optional (`0` to skip) 16-byte result block:
 *   - 0..3  (i32): `reached` (`1` if `residualDistance <= tolerance`, else `0`)
 *   - 4..7  (i32): `iterations`
 *   - 8..15 (f64): `residualDistance`
 *
 * Returns `1` if target reached within `tolerance`, `0` if not reached, or `-1` on invalid arguments.
 */
export function cad_fabrik_ik_solve(
  numJoints: i32,
  jointsPtr: usize,
  targetPtr: usize,
  coneLimitsPtr: usize,
  hingeAxesPtr: usize,
  rootDirPtr: usize,
  tolerance: f64,
  maxIterations: i32,
  outResultPtr: usize,
): i32 {
  if (numJoints <= 0 || jointsPtr == 0 || targetPtr == 0) {
    if (outResultPtr != 0) {
      store<i32>(outResultPtr + 0, 0);
      store<i32>(outResultPtr + 4, 0);
      store<f64>(outResultPtr + 8, 0.0);
    }
    return -1;
  }

  const tol = tolerance > 0.0 ? tolerance : 1e-4;
  const tx = load<f64>(targetPtr + 0);
  const ty = load<f64>(targetPtr + 8);
  const tz = load<f64>(targetPtr + 16);

  if (numJoints == 1) {
    const residual = dist3(load<f64>(jointsPtr + 0), load<f64>(jointsPtr + 8), load<f64>(jointsPtr + 16), tx, ty, tz);
    const reached: i32 = residual <= tol ? 1 : 0;
    if (outResultPtr != 0) {
      store<i32>(outResultPtr + 0, reached);
      store<i32>(outResultPtr + 4, 0);
      store<f64>(outResultPtr + 8, residual);
    }
    return reached;
  }

  const numBones = numJoints - 1;
  const lengthsPtr = atomicChunkAlloc(((<usize>numBones) << 3) as u32) as usize;
  const dirScratch = atomicChunkAlloc(24) as usize;
  if (lengthsPtr == 0 || dirScratch == 0) {
    atomicChunkFree(lengthsPtr);
    atomicChunkFree(dirScratch);
    return -1;
  }

  let totalLen: f64 = 0.0;
  for (let i: i32 = 0; i < numBones; i++) {
    const p0 = jointsPtr + (<usize>i) * 24;
    const p1 = jointsPtr + (<usize>(i + 1)) * 24;
    let bLen = dist3(
      load<f64>(p0 + 0),
      load<f64>(p0 + 8),
      load<f64>(p0 + 16),
      load<f64>(p1 + 0),
      load<f64>(p1 + 8),
      load<f64>(p1 + 16),
    );
    if (bLen < 1e-9) bLen = 1e-9;
    store<f64>(lengthsPtr + ((<usize>i) << 3), bLen);
    totalLen += bLen;
  }

  const rootX = load<f64>(jointsPtr + 0);
  const rootY = load<f64>(jointsPtr + 8);
  const rootZ = load<f64>(jointsPtr + 16);

  // Determine initial root reference direction
  let initDirX: f64 = 1.0;
  let initDirY: f64 = 0.0;
  let initDirZ: f64 = 0.0;
  if (rootDirPtr != 0) {
    const rx = load<f64>(rootDirPtr + 0);
    const ry = load<f64>(rootDirPtr + 8);
    const rz = load<f64>(rootDirPtr + 16);
    const rLen = Math.sqrt(rx * rx + ry * ry + rz * rz);
    if (rLen > 1e-12) {
      const inv = 1.0 / rLen;
      initDirX = rx * inv;
      initDirY = ry * inv;
      initDirZ = rz * inv;
    }
  } else {
    const dx = load<f64>(jointsPtr + 24) - rootX;
    const dy = load<f64>(jointsPtr + 32) - rootY;
    const dz = load<f64>(jointsPtr + 40) - rootZ;
    const dLen = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dLen > 1e-12) {
      const inv = 1.0 / dLen;
      initDirX = dx * inv;
      initDirY = dy * inv;
      initDirZ = dz * inv;
    }
  }

  const endOff = (<usize>numBones) * 24;
  let iter: i32 = 0;

  // Unconstrained unreachable-target fast path
  const rootToTarget = dist3(rootX, rootY, rootZ, tx, ty, tz);
  if (coneLimitsPtr == 0 && hingeAxesPtr == 0 && maxIterations > 0 && rootToTarget >= totalLen) {
    const invD = rootToTarget > 1e-12 ? 1.0 / rootToTarget : 0.0;
    const dirX = (tx - rootX) * invD;
    const dirY = (ty - rootY) * invD;
    const dirZ = (tz - rootZ) * invD;
    for (let i: i32 = 0; i < numBones; i++) {
      const p0 = jointsPtr + (<usize>i) * 24;
      const p1 = jointsPtr + (<usize>(i + 1)) * 24;
      const len = load<f64>(lengthsPtr + ((<usize>i) << 3));
      store<f64>(p1 + 0, load<f64>(p0 + 0) + dirX * len);
      store<f64>(p1 + 8, load<f64>(p0 + 8) + dirY * len);
      store<f64>(p1 + 16, load<f64>(p0 + 16) + dirZ * len);
    }
    iter = 1;
  } else {
    for (; iter < maxIterations; iter++) {
      const curResidual = dist3(
        load<f64>(jointsPtr + endOff + 0),
        load<f64>(jointsPtr + endOff + 8),
        load<f64>(jointsPtr + endOff + 16),
        tx,
        ty,
        tz,
      );
      if (curResidual <= tol) break;

      // Forward pass: end-effector -> root
      store<f64>(jointsPtr + endOff + 0, tx);
      store<f64>(jointsPtr + endOff + 8, ty);
      store<f64>(jointsPtr + endOff + 16, tz);

      for (let i: i32 = numJoints - 2; i >= 0; i--) {
        const pi = jointsPtr + (<usize>i) * 24;
        const pj = jointsPtr + (<usize>(i + 1)) * 24;
        const pix = load<f64>(pi + 0);
        const piy = load<f64>(pi + 8);
        const piz = load<f64>(pi + 16);
        const pjx = load<f64>(pj + 0);
        const pjy = load<f64>(pj + 8);
        const pjz = load<f64>(pj + 16);
        let r = dist3(pix, piy, piz, pjx, pjy, pjz);
        if (r < 1e-12) r = 1e-12;
        const lam = load<f64>(lengthsPtr + ((<usize>i) << 3)) / r;
        const oml = 1.0 - lam;
        store<f64>(pi + 0, oml * pjx + lam * pix);
        store<f64>(pi + 8, oml * pjy + lam * piy);
        store<f64>(pi + 16, oml * pjz + lam * piz);
      }

      // Backward pass: root -> end-effector with angular cone/hinge clamping
      store<f64>(jointsPtr + 0, rootX);
      store<f64>(jointsPtr + 8, rootY);
      store<f64>(jointsPtr + 16, rootZ);

      let prevDirX = initDirX;
      let prevDirY = initDirY;
      let prevDirZ = initDirZ;

      for (let i: i32 = 0; i < numBones; i++) {
        const pi = jointsPtr + (<usize>i) * 24;
        const pj = jointsPtr + (<usize>(i + 1)) * 24;
        const pix = load<f64>(pi + 0);
        const piy = load<f64>(pi + 8);
        const piz = load<f64>(pi + 16);

        const rawX = load<f64>(pj + 0) - pix;
        const rawY = load<f64>(pj + 8) - piy;
        const rawZ = load<f64>(pj + 16) - piz;
        const rawLen = Math.sqrt(rawX * rawX + rawY * rawY + rawZ * rawZ);
        let dirX: f64 = 1.0;
        let dirY: f64 = 0.0;
        let dirZ: f64 = 0.0;
        if (rawLen > 1e-12) {
          const inv = 1.0 / rawLen;
          dirX = rawX * inv;
          dirY = rawY * inv;
          dirZ = rawZ * inv;
        }

        let hasHinge = false;
        let hx: f64 = 0.0;
        let hy: f64 = 0.0;
        let hz: f64 = 0.0;
        if (hingeAxesPtr != 0) {
          const hBase = hingeAxesPtr + (<usize>i) * 24;
          hx = load<f64>(hBase + 0);
          hy = load<f64>(hBase + 8);
          hz = load<f64>(hBase + 16);
          const hLen = Math.sqrt(hx * hx + hy * hy + hz * hz);
          if (hLen > 1e-12) {
            const invH = 1.0 / hLen;
            hx *= invH;
            hy *= invH;
            hz *= invH;
            hasHinge = true;
          }
        }

        let hasCone = false;
        let coneAngle: f64 = Math.PI;
        if (coneLimitsPtr != 0) {
          const limitVal = load<f64>(coneLimitsPtr + ((<usize>i) << 3));
          if (limitVal >= 0.0 && limitVal < Math.PI) {
            hasCone = true;
            coneAngle = limitVal;
          }
        }

        if (hasHinge || hasCone) {
          constrainDirectionConeHinge(
            dirX,
            dirY,
            dirZ,
            prevDirX,
            prevDirY,
            prevDirZ,
            hasHinge,
            hx,
            hy,
            hz,
            hasCone,
            coneAngle,
            dirScratch,
          );
          dirX = load<f64>(dirScratch + 0);
          dirY = load<f64>(dirScratch + 8);
          dirZ = load<f64>(dirScratch + 16);
        }

        const len = load<f64>(lengthsPtr + ((<usize>i) << 3));
        store<f64>(pj + 0, pix + dirX * len);
        store<f64>(pj + 8, piy + dirY * len);
        store<f64>(pj + 16, piz + dirZ * len);

        prevDirX = dirX;
        prevDirY = dirY;
        prevDirZ = dirZ;
      }
    }
  }

  const finalResidual = dist3(
    load<f64>(jointsPtr + endOff + 0),
    load<f64>(jointsPtr + endOff + 8),
    load<f64>(jointsPtr + endOff + 16),
    tx,
    ty,
    tz,
  );
  const reached: i32 = finalResidual <= tol ? 1 : 0;

  if (outResultPtr != 0) {
    store<i32>(outResultPtr + 0, reached);
    store<i32>(outResultPtr + 4, iter);
    store<f64>(outResultPtr + 8, finalResidual);
  }

  atomicChunkFree(lengthsPtr);
  atomicChunkFree(dirScratch);
  return reached;
}
