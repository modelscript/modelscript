// SPDX-License-Identifier: AGPL-3.0-or-later

import { wasmPromoteTet4ToTet10, wasmVoxelizeSurface } from "../wasm/simulate-wasm.js";
import type { Tet4Mesh } from "./tet4-types.js";

export interface BoxMeshOptions {
  width: number;
  height: number;
  depth: number;
  nx: number;
  ny: number;
  nz: number;
  /** Optional origin offset [ox, oy, oz] (default: [0, 0, 0] at box corner or centered). */
  origin?: [number, number, number] | undefined;
  centered?: boolean | undefined;
  /** Element formulation order: 'linear' (default) or 'quadratic' (Tet10). */
  order?: "linear" | "quadratic" | undefined;
  /** Tag names for the 6 outer faces. */
  faceTags?:
    | {
        minX?: string | undefined;
        maxX?: string | undefined;
        minY?: string | undefined;
        maxY?: string | undefined;
        minZ?: string | undefined;
        maxZ?: string | undefined;
      }
    | undefined;
}

export interface VoxelMeshOptions {
  /** 3D occupancy grid of cells (nx * ny * nz). Non-zero value indicates solid. */
  grid: Uint8Array | number[];
  nx: number;
  ny: number;
  nz: number;
  /** Physical lattice cell size in meters (e.g. 0.005 = 5mm). Default: 1.0. */
  dx?: number | undefined;
  /** Physical origin offset [ox, oy, oz]. Defaults to [0, 0, 0]. */
  origin?: [number, number, number] | undefined;
  /** Element formulation order: 'linear' (default) or 'quadratic' (Tet10). */
  order?: "linear" | "quadratic" | undefined;
  /** Optional boundary tag rules or semantic spatial predicates. */
  tagRules?:
    | {
        name: string;
        predicate: (x: number, y: number, z: number, isBoundary: boolean) => boolean;
      }[]
    | undefined;
  /** When true, project exterior voxel boundary vertices onto the closest point on input surface triangles. */
  snapToSurface?: boolean | undefined;
}

export interface SurfaceMeshOptions {
  /** Vertex positions (x, y, z) packed contiguous [x0, y0, z0, x1, y1, z1, ...]. */
  vertices: Float32Array | number[];
  /** Triangle indices [t0_a, t0_b, t0_c, t1_a, ...]. */
  indices: Uint32Array | number[];
  /** Grid resolution along the longest bounding box dimension. Default: 20. */
  resolution?: number | undefined;
  /** Element formulation order: 'linear' (default) or 'quadratic' (Tet10). */
  order?: "linear" | "quadratic" | undefined;
  /** Optional boundary tag rules or semantic spatial predicates. */
  tagRules?:
    | {
        name: string;
        predicate: (x: number, y: number, z: number, isBoundary: boolean) => boolean;
      }[]
    | undefined;
  /** When true, project exterior voxel boundary vertices onto the closest point on input surface triangles. */
  snapToSurface?: boolean | undefined;
}

/**
 * Robust Volumetric Tetrahedral Mesher.
 */
export class Tet4Mesher {
  /**
   * Generates a high-quality tetrahedral mesh for a rectangular beam / prism / plate.
   * Decomposes each hexahedral cell into 5 or 6 tetrahedra with consistent face matching.
   */
  public static createBoxMesh(opts: BoxMeshOptions): Tet4Mesh {
    const { width, height, depth, nx, ny, nz } = opts;
    const numNodesX = nx + 1;
    const numNodesY = ny + 1;
    const numNodesZ = nz + 1;
    const totalNodes = numNodesX * numNodesY * numNodesZ;

    const nodeCoords = new Float32Array(totalNodes * 3);

    const ox = opts.centered ? -width / 2 : opts.origin ? opts.origin[0] : 0;
    const oy = opts.centered ? -height / 2 : opts.origin ? opts.origin[1] : 0;
    const oz = opts.centered ? -depth / 2 : opts.origin ? opts.origin[2] : 0;

    const dx = width / nx;
    const dy = height / ny;
    const dz = depth / nz;

    const nodeIndex = (ix: number, iy: number, iz: number): number => {
      return ix + iy * numNodesX + iz * numNodesX * numNodesY;
    };

    // 1. Generate node coordinates
    for (let iz = 0; iz <= nz; iz++) {
      for (let iy = 0; iy <= ny; iy++) {
        for (let ix = 0; ix <= nx; ix++) {
          const idx = nodeIndex(ix, iy, iz);
          nodeCoords[idx * 3 + 0] = ox + ix * dx;
          nodeCoords[idx * 3 + 1] = oy + iy * dy;
          nodeCoords[idx * 3 + 2] = oz + iz * dz;
        }
      }
    }

    // 2. Subdivide each hexahedral cell into 6 tetrahedra
    const totalHexCells = nx * ny * nz;
    const elements = new Uint32Array(totalHexCells * 6 * 4);
    let elemPtr = 0;

    for (let iz = 0; iz < nz; iz++) {
      for (let iy = 0; iy < ny; iy++) {
        for (let ix = 0; ix < nx; ix++) {
          // Hex vertices:
          // Bottom face (z): v0=(0,0,0), v1=(1,0,0), v2=(1,1,0), v3=(0,1,0)
          // Top face (z+1):  v4=(0,0,1), v5=(1,0,1), v6=(1,1,1), v7=(0,1,1)
          const v0 = nodeIndex(ix, iy, iz);
          const v1 = nodeIndex(ix + 1, iy, iz);
          const v2 = nodeIndex(ix + 1, iy + 1, iz);
          const v3 = nodeIndex(ix, iy + 1, iz);

          const v4 = nodeIndex(ix, iy, iz + 1);
          const v5 = nodeIndex(ix + 1, iy, iz + 1);
          const v6 = nodeIndex(ix + 1, iy + 1, iz + 1);
          const v7 = nodeIndex(ix, iy + 1, iz + 1);

          // Exact 6-permutation Kuhn subdivision of a cube [0, 1]^3 (all positively oriented, det > 0):
          const tets: [number, number, number, number][] = [
            [v0, v1, v2, v6],
            [v0, v5, v1, v6],
            [v0, v2, v3, v6],
            [v0, v3, v7, v6],
            [v0, v4, v5, v6],
            [v0, v7, v4, v6],
          ];

          for (const [n0, n1, n2, n3] of tets) {
            elements[elemPtr++] = n0;
            elements[elemPtr++] = n1;
            elements[elemPtr++] = n2;
            elements[elemPtr++] = n3;
          }
        }
      }
    }

    // 3. Classify boundary nodes into tags
    const boundaryNodes = new Map<string, number[]>();
    const faceTags = opts.faceTags ?? {
      minX: "fixed_support",
      maxX: "tip_load",
    };

    const addTaggedNode = (tag: string | undefined, nIdx: number) => {
      if (!tag) return;
      let list = boundaryNodes.get(tag);
      if (!list) {
        list = [];
        boundaryNodes.set(tag, list);
      }
      list.push(nIdx);
    };

    for (let iz = 0; iz <= nz; iz++) {
      for (let iy = 0; iy <= ny; iy++) {
        for (let ix = 0; ix <= nx; ix++) {
          const idx = nodeIndex(ix, iy, iz);
          if (ix === 0) addTaggedNode(faceTags.minX, idx);
          if (ix === nx) addTaggedNode(faceTags.maxX, idx);
          if (iy === 0) addTaggedNode(faceTags.minY, idx);
          if (iy === ny) addTaggedNode(faceTags.maxY, idx);
          if (iz === 0) addTaggedNode(faceTags.minZ, idx);
          if (iz === nz) addTaggedNode(faceTags.maxZ, idx);
        }
      }
    }

    const linearMesh: Tet4Mesh = {
      nodeCoords,
      elements,
      numNodes: totalNodes,
      numElements: totalHexCells * 6,
      elementOrder: "linear",
      nodesPerElement: 4,
      boundaryNodes,
    };

    if (opts.order === "quadratic") {
      return Tet4Mesher.convertToQuadratic(linearMesh);
    }

    return linearMesh;
  }

  /**
   * Converts a linear 4-node tetrahedral mesh (Tet4) into a quadratic 10-node mesh (Tet10).
   * Inserts mid-edge nodes on all unique element edges and updates boundary classifications.
   */
  public static convertToQuadratic(linear: Tet4Mesh): Tet4Mesh {
    const { nodeCoords, elements, numNodes, numElements, boundaryNodes } = linear;

    const wasmQuad = wasmPromoteTet4ToTet10(nodeCoords, numNodes, elements, numElements);
    if (wasmQuad) {
      const { quadCoords, quadElements, edgePairs, midCount } = wasmQuad;
      const quadBoundaryNodes = new Map<string, number[]>();
      for (const [tag, nodes] of boundaryNodes.entries()) {
        const nodeSet = new Set(nodes);
        const quadList = [...nodes];
        for (let i = 0; i < midCount; i++) {
          const a = edgePairs[i * 2]!;
          const b = edgePairs[i * 2 + 1]!;
          if (nodeSet.has(a) && nodeSet.has(b)) {
            quadList.push(numNodes + i);
          }
        }
        quadBoundaryNodes.set(tag, quadList);
      }
      return {
        nodeCoords: quadCoords,
        elements: quadElements,
        numNodes: numNodes + midCount,
        numElements,
        elementOrder: "quadratic",
        nodesPerElement: 10,
        boundaryNodes: quadBoundaryNodes,
      };
    }

    const edgeMap = new Map<string, number>();
    const midCoords: number[] = [];

    const getMidEdgeNode = (n0: number, n1: number): number => {
      const minN = Math.min(n0, n1);
      const maxN = Math.max(n0, n1);
      const key = `${minN}_${maxN}`;
      let midIdx = edgeMap.get(key);
      if (midIdx === undefined) {
        midIdx = numNodes + edgeMap.size;
        edgeMap.set(key, midIdx);
        midCoords.push(
          (nodeCoords[minN * 3 + 0]! + nodeCoords[maxN * 3 + 0]!) / 2.0,
          (nodeCoords[minN * 3 + 1]! + nodeCoords[maxN * 3 + 1]!) / 2.0,
          (nodeCoords[minN * 3 + 2]! + nodeCoords[maxN * 3 + 2]!) / 2.0,
        );
      }
      return midIdx;
    };

    const quadElements = new Uint32Array(numElements * 10);
    for (let e = 0; e < numElements; e++) {
      const n0 = elements[e * 4 + 0]!;
      const n1 = elements[e * 4 + 1]!;
      const n2 = elements[e * 4 + 2]!;
      const n3 = elements[e * 4 + 3]!;

      const n4 = getMidEdgeNode(n0, n1);
      const n5 = getMidEdgeNode(n1, n2);
      const n6 = getMidEdgeNode(n2, n0);
      const n7 = getMidEdgeNode(n0, n3);
      const n8 = getMidEdgeNode(n1, n3);
      const n9 = getMidEdgeNode(n2, n3);

      quadElements[e * 10 + 0] = n0;
      quadElements[e * 10 + 1] = n1;
      quadElements[e * 10 + 2] = n2;
      quadElements[e * 10 + 3] = n3;
      quadElements[e * 10 + 4] = n4;
      quadElements[e * 10 + 5] = n5;
      quadElements[e * 10 + 6] = n6;
      quadElements[e * 10 + 7] = n7;
      quadElements[e * 10 + 8] = n8;
      quadElements[e * 10 + 9] = n9;
    }

    const totalNodes = numNodes + edgeMap.size;
    const quadCoords = new Float32Array(totalNodes * 3);
    quadCoords.set(nodeCoords, 0);
    quadCoords.set(midCoords, numNodes * 3);

    // Update boundary nodes: mid-nodes whose endpoints both belong to a boundary tag also belong to it
    const quadBoundaryNodes = new Map<string, number[]>();
    for (const [tag, nodes] of boundaryNodes.entries()) {
      const nodeSet = new Set(nodes);
      const quadList = [...nodes];
      for (const [key, midIdx] of edgeMap.entries()) {
        const [aStr, bStr] = key.split("_");
        const a = parseInt(aStr!, 10);
        const b = parseInt(bStr!, 10);
        if (nodeSet.has(a) && nodeSet.has(b)) {
          quadList.push(midIdx);
        }
      }
      quadBoundaryNodes.set(tag, quadList);
    }

    return {
      nodeCoords: quadCoords,
      elements: quadElements,
      numNodes: totalNodes,
      numElements,
      elementOrder: "quadratic",
      nodesPerElement: 10,
      boundaryNodes: quadBoundaryNodes,
    };
  }

  /**
   * Generates a conformal tetrahedral mesh from an arbitrary 3D voxel occupancy grid.
   * Uses alternating parity 5-tetrahedron Kuhn subdivision to ensure strictly matching internal
   * face diagonals across all neighboring solid voxels.
   */
  public static createFromVoxelGrid(opts: VoxelMeshOptions): Tet4Mesh {
    const { grid, nx, ny, nz } = opts;
    const dx = opts.dx ?? 1.0;
    const ox = opts.origin ? opts.origin[0] : 0;
    const oy = opts.origin ? opts.origin[1] : 0;
    const oz = opts.origin ? opts.origin[2] : 0;

    const numCornersX = nx + 1;
    const numCornersY = ny + 1;
    const numCornersZ = nz + 1;
    const totalCorners = numCornersX * numCornersY * numCornersZ;

    const cornerIndex = (ix: number, iy: number, iz: number): number => {
      return ix + iy * numCornersX + iz * numCornersX * numCornersY;
    };

    const isSolid = (ix: number, iy: number, iz: number): boolean => {
      if (ix < 0 || ix >= nx || iy < 0 || iy >= ny || iz < 0 || iz >= nz) return false;
      return grid[ix + iy * nx + iz * nx * ny] !== 0;
    };

    // Compact active node map to avoid unreferenced vertex allocations
    const cornerToActiveNode = new Int32Array(totalCorners).fill(-1);
    const activeCoords: number[] = [];
    const isNodeBoundary = new Uint8Array(totalCorners);

    const getOrCreateNode = (ix: number, iy: number, iz: number): number => {
      const cIdx = cornerIndex(ix, iy, iz);
      let nIdx = cornerToActiveNode[cIdx]!;
      if (nIdx === -1) {
        nIdx = activeCoords.length / 3;
        cornerToActiveNode[cIdx] = nIdx;
        activeCoords.push(ox + ix * dx, oy + iy * dx, oz + iz * dx);
      }
      return nIdx;
    };

    const elements: number[] = [];

    // Helper: ensure positive orientation (n1 - n0) x (n2 - n0) . (n3 - n0) > 0
    const addTet = (n0: number, n1: number, n2: number, n3: number) => {
      const x0 = activeCoords[n0 * 3 + 0]!,
        y0 = activeCoords[n0 * 3 + 1]!,
        z0 = activeCoords[n0 * 3 + 2]!;
      const x1 = activeCoords[n1 * 3 + 0]!,
        y1 = activeCoords[n1 * 3 + 1]!,
        z1 = activeCoords[n1 * 3 + 2]!;
      const x2 = activeCoords[n2 * 3 + 0]!,
        y2 = activeCoords[n2 * 3 + 1]!,
        z2 = activeCoords[n2 * 3 + 2]!;
      const x3 = activeCoords[n3 * 3 + 0]!,
        y3 = activeCoords[n3 * 3 + 1]!,
        z3 = activeCoords[n3 * 3 + 2]!;

      const v1x = x1 - x0,
        v1y = y1 - y0,
        v1z = z1 - z0;
      const v2x = x2 - x0,
        v2y = y2 - y0,
        v2z = z2 - z0;
      const v3x = x3 - x0,
        v3y = y3 - y0,
        v3z = z3 - z0;

      const crossX = v1y * v2z - v1z * v2y;
      const crossY = v1z * v2x - v1x * v2z;
      const crossZ = v1x * v2y - v1y * v2x;

      const det = crossX * v3x + crossY * v3y + crossZ * v3z;
      if (det > 0) {
        elements.push(n0, n1, n2, n3);
      } else {
        elements.push(n0, n1, n3, n2);
      }
    };

    let minSolidX = nx,
      maxSolidX = 0;
    let minSolidY = ny,
      maxSolidY = 0;
    let minSolidZ = nz,
      maxSolidZ = 0;

    for (let iz = 0; iz < nz; iz++) {
      for (let iy = 0; iy < ny; iy++) {
        for (let ix = 0; ix < nx; ix++) {
          if (!isSolid(ix, iy, iz)) continue;

          minSolidX = Math.min(minSolidX, ix);
          maxSolidX = Math.max(maxSolidX, ix);
          minSolidY = Math.min(minSolidY, iy);
          maxSolidY = Math.max(maxSolidY, iy);
          minSolidZ = Math.min(minSolidZ, iz);
          maxSolidZ = Math.max(maxSolidZ, iz);

          const v0 = getOrCreateNode(ix, iy, iz);
          const v1 = getOrCreateNode(ix + 1, iy, iz);
          const v2 = getOrCreateNode(ix + 1, iy + 1, iz);
          const v3 = getOrCreateNode(ix, iy + 1, iz);
          const v4 = getOrCreateNode(ix, iy, iz + 1);
          const v5 = getOrCreateNode(ix + 1, iy, iz + 1);
          const v6 = getOrCreateNode(ix + 1, iy + 1, iz + 1);
          const v7 = getOrCreateNode(ix, iy + 1, iz + 1);

          // Tag boundary nodes on exposed faces
          if (!isSolid(ix - 1, iy, iz)) {
            isNodeBoundary[v0] = 1;
            isNodeBoundary[v3] = 1;
            isNodeBoundary[v7] = 1;
            isNodeBoundary[v4] = 1;
          }
          if (!isSolid(ix + 1, iy, iz)) {
            isNodeBoundary[v1] = 1;
            isNodeBoundary[v2] = 1;
            isNodeBoundary[v6] = 1;
            isNodeBoundary[v5] = 1;
          }
          if (!isSolid(ix, iy - 1, iz)) {
            isNodeBoundary[v0] = 1;
            isNodeBoundary[v1] = 1;
            isNodeBoundary[v5] = 1;
            isNodeBoundary[v4] = 1;
          }
          if (!isSolid(ix, iy + 1, iz)) {
            isNodeBoundary[v3] = 1;
            isNodeBoundary[v2] = 1;
            isNodeBoundary[v6] = 1;
            isNodeBoundary[v7] = 1;
          }
          if (!isSolid(ix, iy, iz - 1)) {
            isNodeBoundary[v0] = 1;
            isNodeBoundary[v1] = 1;
            isNodeBoundary[v2] = 1;
            isNodeBoundary[v3] = 1;
          }
          if (!isSolid(ix, iy, iz + 1)) {
            isNodeBoundary[v4] = 1;
            isNodeBoundary[v5] = 1;
            isNodeBoundary[v6] = 1;
            isNodeBoundary[v7] = 1;
          }

          // Alternating parity 5-tet subdivision
          if ((ix + iy + iz) % 2 === 0) {
            addTet(v0, v1, v3, v4);
            addTet(v1, v2, v3, v6);
            addTet(v1, v4, v5, v6);
            addTet(v3, v4, v7, v6);
            addTet(v1, v3, v4, v6);
          } else {
            addTet(v0, v1, v2, v5);
            addTet(v0, v2, v3, v7);
            addTet(v0, v4, v5, v7);
            addTet(v2, v5, v6, v7);
            addTet(v0, v2, v5, v7);
          }
        }
      }
    }

    const totalActiveNodes = activeCoords.length / 3;
    const boundaryNodes = new Map<string, number[]>();

    // Classify boundary nodes
    if (opts.tagRules && opts.tagRules.length > 0) {
      for (let n = 0; n < totalActiveNodes; n++) {
        const x = activeCoords[n * 3 + 0]!;
        const y = activeCoords[n * 3 + 1]!;
        const z = activeCoords[n * 3 + 2]!;
        const isBoundary = isNodeBoundary[n] === 1;
        for (const rule of opts.tagRules) {
          if (rule.predicate(x, y, z, isBoundary)) {
            let list = boundaryNodes.get(rule.name);
            if (!list) {
              list = [];
              boundaryNodes.set(rule.name, list);
            }
            list.push(n);
          }
        }
      }
    } else {
      // Default boundary tags based on bounding extents
      const tol = dx * 0.5;
      const minXVal = ox + minSolidX * dx;
      const maxXVal = ox + (maxSolidX + 1) * dx;
      for (let n = 0; n < totalActiveNodes; n++) {
        const x = activeCoords[n * 3 + 0]!;
        if (Math.abs(x - minXVal) <= tol) {
          let list = boundaryNodes.get("fixed_support");
          if (!list) {
            list = [];
            boundaryNodes.set("fixed_support", list);
          }
          list.push(n);
        }
        if (Math.abs(x - maxXVal) <= tol) {
          let list = boundaryNodes.get("tip_load");
          if (!list) {
            list = [];
            boundaryNodes.set("tip_load", list);
          }
          list.push(n);
        }
      }
    }

    const linearMesh: Tet4Mesh = {
      nodeCoords: new Float32Array(activeCoords),
      elements: new Uint32Array(elements),
      numNodes: totalActiveNodes,
      numElements: elements.length / 4,
      elementOrder: "linear",
      nodesPerElement: 4,
      boundaryNodes,
    };

    if (opts.order === "quadratic") {
      return Tet4Mesher.convertToQuadratic(linearMesh);
    }

    return linearMesh;
  }

  /**
   * Discretizes and tetrahedralizes an arbitrary closed watertight surface mesh
   * into a conformal volumetric Tet4/Tet10 mesh with zero external dependencies.
   */
  public static createFromSurfaceMesh(opts: SurfaceMeshOptions, extraOpts?: { snapToSurface?: boolean }): Tet4Mesh {
    const { vertices, indices } = opts;
    const snapToSurface = opts.snapToSurface ?? extraOpts?.snapToSurface ?? false;
    const numVerts = vertices.length / 3;
    const numTriangles = indices.length / 3;

    if (numVerts < 4 || numTriangles < 4) {
      throw new Error("Invalid surface mesh: requires at least 4 vertices and 4 triangles.");
    }

    // 1. Compute bounding box
    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity;
    let maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;

    for (let i = 0; i < numVerts; i++) {
      const x = vertices[i * 3 + 0]!;
      const y = vertices[i * 3 + 1]!;
      const z = vertices[i * 3 + 2]!;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }

    const extentX = Math.max(1e-5, maxX - minX);
    const extentY = Math.max(1e-5, maxY - minY);
    const extentZ = Math.max(1e-5, maxZ - minZ);
    const maxExtent = Math.max(extentX, extentY, extentZ);

    const resolution = opts.resolution ?? 20;
    const dx = maxExtent / resolution;

    // Add 1-cell margin around bounds
    const ox = minX - dx;
    const oy = minY - dx;
    const oz = minZ - dx;

    const nx = Math.ceil((extentX + 2 * dx) / dx);
    const ny = Math.ceil((extentY + 2 * dx) / dx);
    const nz = Math.ceil((extentZ + 2 * dx) / dx);

    const finalizeVoxelGrid = (voxelGrid: Uint8Array): Tet4Mesh => {
      const linearMesh = Tet4Mesher.createFromVoxelGrid({
        grid: voxelGrid,
        nx,
        ny,
        nz,
        dx,
        origin: [ox, oy, oz],
        order: snapToSurface ? "linear" : opts.order,
        tagRules: opts.tagRules,
      });

      if (!snapToSurface) {
        return linearMesh;
      }

      const boundaryMask = Tet4Mesher.snapBoundaryVerticesToSurface(linearMesh, vertices, indices);

      if (opts.tagRules && opts.tagRules.length > 0) {
        linearMesh.boundaryNodes.clear();
        for (let n = 0; n < linearMesh.numNodes; n++) {
          const x = linearMesh.nodeCoords[n * 3 + 0]!;
          const y = linearMesh.nodeCoords[n * 3 + 1]!;
          const z = linearMesh.nodeCoords[n * 3 + 2]!;
          const isBoundary = boundaryMask[n] === 1;
          for (const rule of opts.tagRules) {
            if (rule.predicate(x, y, z, isBoundary)) {
              let list = linearMesh.boundaryNodes.get(rule.name);
              if (!list) {
                list = [];
                linearMesh.boundaryNodes.set(rule.name, list);
              }
              list.push(n);
            }
          }
        }
      }

      if (opts.order === "quadratic") {
        return Tet4Mesher.convertToQuadratic(linearMesh);
      }
      return linearMesh;
    };

    const vertsF32 = vertices instanceof Float32Array ? vertices : new Float32Array(vertices);
    const idxU32 = indices instanceof Uint32Array ? indices : new Uint32Array(indices);
    const wasmVox = wasmVoxelizeSurface(vertsF32, idxU32, nx, ny, nz, ox, oy, oz, dx);
    if (wasmVox) {
      return finalizeVoxelGrid(wasmVox.grid);
    }

    const grid = new Uint8Array(nx * ny * nz);

    // 2. Precompute per-triangle AABB extents for fast ray candidate filtering
    const triAABB = new Float32Array(numTriangles * 4); // [minY, maxY, minZ, maxZ]
    for (let t = 0; t < numTriangles; t++) {
      const i0 = indices[t * 3 + 0]!;
      const i1 = indices[t * 3 + 1]!;
      const i2 = indices[t * 3 + 2]!;

      const y0 = vertices[i0 * 3 + 1]!,
        y1 = vertices[i1 * 3 + 1]!,
        y2 = vertices[i2 * 3 + 1]!;
      const z0 = vertices[i0 * 3 + 2]!,
        z1 = vertices[i1 * 3 + 2]!,
        z2 = vertices[i2 * 3 + 2]!;

      triAABB[t * 4 + 0] = Math.min(y0, y1, y2);
      triAABB[t * 4 + 1] = Math.max(y0, y1, y2);
      triAABB[t * 4 + 2] = Math.min(z0, z1, z2);
      triAABB[t * 4 + 3] = Math.max(z0, z1, z2);
    }

    // Irrational ray perturbation to eliminate shared-edge / coplanar vertex degeneracy
    const rdx = 1.0;
    const rdy = 1.41421356e-6;
    const rdz = 1.7320508e-5;

    // 3. Fast 1D Ray-Sweep Interval Filling per (iy, iz) scanline
    for (let iz = 0; iz < nz; iz++) {
      const cz = oz + (iz + 0.5) * dx;

      for (let iy = 0; iy < ny; iy++) {
        const cy = oy + (iy + 0.5) * dx;

        // Collect all intersection X-coordinates along this scanline
        const hitX: number[] = [];

        for (let t = 0; t < numTriangles; t++) {
          const tMinY = triAABB[t * 4 + 0]!;
          const tMaxY = triAABB[t * 4 + 1]!;
          const tMinZ = triAABB[t * 4 + 2]!;
          const tMaxZ = triAABB[t * 4 + 3]!;

          // AABB rejection
          if (cy < tMinY || cy > tMaxY || cz < tMinZ || cz > tMaxZ) continue;

          const i0 = indices[t * 3 + 0]!;
          const i1 = indices[t * 3 + 1]!;
          const i2 = indices[t * 3 + 2]!;

          const v0x = vertices[i0 * 3 + 0]!,
            v0y = vertices[i0 * 3 + 1]!,
            v0z = vertices[i0 * 3 + 2]!;
          const v1x = vertices[i1 * 3 + 0]!,
            v1y = vertices[i1 * 3 + 1]!,
            v1z = vertices[i1 * 3 + 2]!;
          const v2x = vertices[i2 * 3 + 0]!,
            v2y = vertices[i2 * 3 + 1]!,
            v2z = vertices[i2 * 3 + 2]!;

          const e1x = v1x - v0x,
            e1y = v1y - v0y,
            e1z = v1z - v0z;
          const e2x = v2x - v0x,
            e2y = v2y - v0y,
            e2z = v2z - v0z;

          // pvec = rayDir x e2
          const pvecX = rdy * e2z - rdz * e2y;
          const pvecY = rdz * e2x - rdx * e2z;
          const pvecZ = rdx * e2y - rdy * e2x;

          const det = e1x * pvecX + e1y * pvecY + e1z * pvecZ;
          if (Math.abs(det) < 1e-11) continue;

          const invDet = 1.0 / det;
          const tvecX = ox - v0x,
            tvecY = cy - v0y,
            tvecZ = cz - v0z;

          const u = (tvecX * pvecX + tvecY * pvecY + tvecZ * pvecZ) * invDet;
          if (u < 0 || u > 1) continue;

          // qvec = tvec x e1
          const qvecX = tvecY * e1z - tvecZ * e1y;
          const qvecY = tvecZ * e1x - tvecX * e1z;
          const qvecZ = tvecX * e1y - tvecY * e1x;

          const v = (rdx * qvecX + rdy * qvecY + rdz * qvecZ) * invDet;
          if (v < 0 || u + v > 1) continue;

          const tRay = (e2x * qvecX + e2y * qvecY + e2z * qvecZ) * invDet;
          if (tRay > 0) {
            hitX.push(ox + tRay * rdx);
          }
        }

        if (hitX.length < 2) continue;
        hitX.sort((a, b) => a - b);

        // Fill interior intervals [hitX[2k], hitX[2k+1]]
        for (let k = 0; k < hitX.length - 1; k += 2) {
          const xStart = hitX[k]!;
          const xEnd = hitX[k + 1]!;

          const startCell = Math.max(0, Math.floor((xStart - ox) / dx));
          const endCell = Math.min(nx - 1, Math.ceil((xEnd - ox) / dx) - 1);

          for (let ix = startCell; ix <= endCell; ix++) {
            const cellCenterX = ox + (ix + 0.5) * dx;
            if (cellCenterX >= xStart && cellCenterX <= xEnd) {
              grid[ix + iy * nx + iz * nx * ny] = 1;
            }
          }
        }
      }
    }

    return finalizeVoxelGrid(grid);
  }

  /**
   * Projects exterior boundary vertices of a linear Tet4 voxel mesh onto the closest point on the
   * input surface triangles, validating detJ > 1e-18 on all incident tetrahedra and rejecting/reverting
   * any move that would invert or overly degenerate an incident element.
   */
  private static snapBoundaryVerticesToSurface(
    mesh: Tet4Mesh,
    vertices: Float32Array | number[],
    indices: Uint32Array | number[],
  ): Uint8Array {
    const { nodeCoords, elements, numNodes, numElements } = mesh;
    const isBoundary = new Uint8Array(numNodes);
    const nodeToTets: number[][] = Array.from({ length: numNodes }, () => []);
    const faceCounts = new Map<string, number>();
    const faceNodes = new Map<string, [number, number, number]>();

    const recordFace = (a: number, b: number, c: number) => {
      let x = a,
        y = b,
        z = c;
      if (x > y) {
        const t = x;
        x = y;
        y = t;
      }
      if (y > z) {
        const t = y;
        y = z;
        z = t;
      }
      if (x > y) {
        const t = x;
        x = y;
        y = t;
      }
      const key = `${x}_${y}_${z}`;
      const prev = faceCounts.get(key);
      if (prev === undefined) {
        faceCounts.set(key, 1);
        faceNodes.set(key, [x, y, z]);
      } else {
        faceCounts.set(key, prev + 1);
      }
    };

    for (let e = 0; e < numElements; e++) {
      const n0 = elements[e * 4 + 0]!;
      const n1 = elements[e * 4 + 1]!;
      const n2 = elements[e * 4 + 2]!;
      const n3 = elements[e * 4 + 3]!;
      nodeToTets[n0]!.push(e);
      nodeToTets[n1]!.push(e);
      nodeToTets[n2]!.push(e);
      nodeToTets[n3]!.push(e);
      recordFace(n0, n1, n2);
      recordFace(n0, n1, n3);
      recordFace(n0, n2, n3);
      recordFace(n1, n2, n3);
    }

    for (const [key, count] of faceCounts.entries()) {
      if (count === 1) {
        const [a, b, c] = faceNodes.get(key)!;
        isBoundary[a] = 1;
        isBoundary[b] = 1;
        isBoundary[c] = 1;
      }
    }

    const numTriangles = indices.length / 3;
    const triBounds = new Float64Array(numTriangles * 6);
    for (let t = 0; t < numTriangles; t++) {
      const i0 = indices[t * 3 + 0]!;
      const i1 = indices[t * 3 + 1]!;
      const i2 = indices[t * 3 + 2]!;
      const x0 = vertices[i0 * 3 + 0]!,
        y0 = vertices[i0 * 3 + 1]!,
        z0 = vertices[i0 * 3 + 2]!;
      const x1 = vertices[i1 * 3 + 0]!,
        y1 = vertices[i1 * 3 + 1]!,
        z1 = vertices[i1 * 3 + 2]!;
      const x2 = vertices[i2 * 3 + 0]!,
        y2 = vertices[i2 * 3 + 1]!,
        z2 = vertices[i2 * 3 + 2]!;
      triBounds[t * 6 + 0] = Math.min(x0, x1, x2);
      triBounds[t * 6 + 1] = Math.min(y0, y1, y2);
      triBounds[t * 6 + 2] = Math.min(z0, z1, z2);
      triBounds[t * 6 + 3] = Math.max(x0, x1, x2);
      triBounds[t * 6 + 4] = Math.max(y0, y1, y2);
      triBounds[t * 6 + 5] = Math.max(z0, z1, z2);
    }

    const computeTetDetJ = (e: number): number => {
      const n0 = elements[e * 4 + 0]!;
      const n1 = elements[e * 4 + 1]!;
      const n2 = elements[e * 4 + 2]!;
      const n3 = elements[e * 4 + 3]!;
      const x0 = nodeCoords[n0 * 3 + 0]!,
        y0 = nodeCoords[n0 * 3 + 1]!,
        z0 = nodeCoords[n0 * 3 + 2]!;
      const x21 = nodeCoords[n1 * 3 + 0]! - x0,
        y21 = nodeCoords[n1 * 3 + 1]! - y0,
        z21 = nodeCoords[n1 * 3 + 2]! - z0;
      const x31 = nodeCoords[n2 * 3 + 0]! - x0,
        y31 = nodeCoords[n2 * 3 + 1]! - y0,
        z31 = nodeCoords[n2 * 3 + 2]! - z0;
      const x41 = nodeCoords[n3 * 3 + 0]! - x0,
        y41 = nodeCoords[n3 * 3 + 1]! - y0,
        z41 = nodeCoords[n3 * 3 + 2]! - z0;
      return x21 * (y31 * z41 - y41 * z31) - y21 * (x31 * z41 - x41 * z31) + z21 * (x31 * y41 - x41 * y31);
    };

    const closestOnTriangle = (
      px: number,
      py: number,
      pz: number,
      ax: number,
      ay: number,
      az: number,
      bx: number,
      by: number,
      bz: number,
      cx: number,
      cy: number,
      cz: number,
    ): [number, number, number] => {
      const abx = bx - ax,
        aby = by - ay,
        abz = bz - az;
      const acx = cx - ax,
        acy = cy - ay,
        acz = cz - az;
      const apx = px - ax,
        apy = py - ay,
        apz = pz - az;

      const d1 = abx * apx + aby * apy + abz * apz;
      const d2 = acx * apx + acy * apy + acz * apz;
      if (d1 <= 0.0 && d2 <= 0.0) return [ax, ay, az];

      const bpx = px - bx,
        bpy = py - by,
        bpz = pz - bz;
      const d3 = abx * bpx + aby * bpy + abz * bpz;
      const d4 = acx * bpx + acy * bpy + acz * bpz;
      if (d3 >= 0.0 && d4 <= d3) return [bx, by, bz];

      const vc = d1 * d4 - d3 * d2;
      if (vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0) {
        const v = d1 / (d1 - d3);
        return [ax + v * abx, ay + v * aby, az + v * abz];
      }

      const cpx = px - cx,
        cpy = py - cy,
        cpz = pz - cz;
      const d5 = abx * cpx + aby * cpy + abz * cpz;
      const d6 = acx * cpx + acy * cpy + acz * cpz;
      if (d6 >= 0.0 && d5 <= d6) return [cx, cy, cz];

      const vb = d5 * d2 - d1 * d6;
      if (vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0) {
        const w = d2 / (d2 - d6);
        return [ax + w * acx, ay + w * acy, az + w * acz];
      }

      const va = d3 * d6 - d5 * d4;
      if (va <= 0.0 && d4 - d3 >= 0.0 && d5 - d6 >= 0.0) {
        const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
        return [bx + w * (cx - bx), by + w * (cy - by), bz + w * (cz - bz)];
      }

      const denom = 1.0 / (va + vb + vc);
      const v = vb * denom;
      const w = vc * denom;
      return [ax + abx * v + acx * w, ay + aby * v + acy * w, az + abz * v + acz * w];
    };

    const dampFactors = [1.0, 0.75, 0.5, 0.25];
    for (let v = 0; v < numNodes; v++) {
      if (isBoundary[v] !== 1) continue;
      const incident = nodeToTets[v]!;
      if (incident.length === 0) continue;

      const origX = nodeCoords[v * 3 + 0]!;
      const origY = nodeCoords[v * 3 + 1]!;
      const origZ = nodeCoords[v * 3 + 2]!;

      let bestDistSq = Infinity;
      let targetX = origX;
      let targetY = origY;
      let targetZ = origZ;

      for (let t = 0; t < numTriangles; t++) {
        const minTx = triBounds[t * 6 + 0]!;
        const minTy = triBounds[t * 6 + 1]!;
        const minTz = triBounds[t * 6 + 2]!;
        const maxTx = triBounds[t * 6 + 3]!;
        const maxTy = triBounds[t * 6 + 4]!;
        const maxTz = triBounds[t * 6 + 5]!;

        const gx = origX < minTx ? minTx - origX : origX > maxTx ? origX - maxTx : 0.0;
        const gy = origY < minTy ? minTy - origY : origY > maxTy ? origY - maxTy : 0.0;
        const gz = origZ < minTz ? minTz - origZ : origZ > maxTz ? origZ - maxTz : 0.0;
        if (gx * gx + gy * gy + gz * gz >= bestDistSq) continue;

        const i0 = indices[t * 3 + 0]!;
        const i1 = indices[t * 3 + 1]!;
        const i2 = indices[t * 3 + 2]!;
        const [cx, cy, cz] = closestOnTriangle(
          origX,
          origY,
          origZ,
          vertices[i0 * 3 + 0]!,
          vertices[i0 * 3 + 1]!,
          vertices[i0 * 3 + 2]!,
          vertices[i1 * 3 + 0]!,
          vertices[i1 * 3 + 1]!,
          vertices[i1 * 3 + 2]!,
          vertices[i2 * 3 + 0]!,
          vertices[i2 * 3 + 1]!,
          vertices[i2 * 3 + 2]!,
        );
        const dx = cx - origX;
        const dy = cy - origY;
        const dz = cz - origZ;
        const distSq = dx * dx + dy * dy + dz * dz;
        if (distSq < bestDistSq) {
          bestDistSq = distSq;
          targetX = cx;
          targetY = cy;
          targetZ = cz;
        }
      }

      if (bestDistSq <= 1e-24) continue;

      let minInitialDetJ = Infinity;
      for (let k = 0; k < incident.length; k++) {
        const d = computeTetDetJ(incident[k]!);
        if (d < minInitialDetJ) minInitialDetJ = d;
      }
      const minAllowedDetJ = Math.max(1e-18, 0.05 * minInitialDetJ);

      let accepted = false;
      for (let aIdx = 0; aIdx < dampFactors.length; aIdx++) {
        const alpha = dampFactors[aIdx]!;
        nodeCoords[v * 3 + 0] = origX + alpha * (targetX - origX);
        nodeCoords[v * 3 + 1] = origY + alpha * (targetY - origY);
        nodeCoords[v * 3 + 2] = origZ + alpha * (targetZ - origZ);

        let valid = true;
        for (let k = 0; k < incident.length; k++) {
          const detJ = computeTetDetJ(incident[k]!);
          if (!Number.isFinite(detJ) || detJ <= minAllowedDetJ) {
            valid = false;
            break;
          }
        }
        if (valid) {
          accepted = true;
          break;
        }
      }

      if (!accepted) {
        nodeCoords[v * 3 + 0] = origX;
        nodeCoords[v * 3 + 1] = origY;
        nodeCoords[v * 3 + 2] = origZ;
      }
    }

    return isBoundary;
  }
}
