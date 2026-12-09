// SPDX-License-Identifier: AGPL-3.0-or-later

import { getDefaultWasmExports } from "@modelscript/runtime";

export interface BoundaryLayerOptions {
  /** First layer height in meters (default: 0.0005 = 0.5mm). */
  firstLayerHeight?: number | undefined;
  /** Number of inflation layers (default: 3). */
  numLayers?: number | undefined;
  /** Geometric expansion ratio between consecutive layers (default: 1.2). */
  growthRatio?: number | undefined;
  /** Tag name for the inflated boundary layer elements. Default: 'boundary_layer'. */
  layerTag?: string | undefined;
}

export interface ExtrusionResult {
  nodeCoords: Float32Array;
  elements: Uint32Array;
  numNodes: number;
  numElements: number;
  layerNodeIndices: number[][]; // per-layer node index arrays
}

/**
 * Compute signed Jacobian determinant 6 * V_signed = (x_b - x_a) . ((x_c - x_a) x (x_d - x_a))
 * for tetrahedron [a, b, c, d].
 */
function signedTetJacobian(coords: Float32Array, a: number, b: number, c: number, d: number): number {
  const ax = coords[a * 3]!;
  const ay = coords[a * 3 + 1]!;
  const az = coords[a * 3 + 2]!;

  const ux = coords[b * 3]! - ax;
  const uy = coords[b * 3 + 1]! - ay;
  const uz = coords[b * 3 + 2]! - az;

  const vx = coords[c * 3]! - ax;
  const vy = coords[c * 3 + 1]! - ay;
  const vz = coords[c * 3 + 2]! - az;

  const wx = coords[d * 3]! - ax;
  const wy = coords[d * 3 + 1]! - ay;
  const wz = coords[d * 3 + 2]! - az;

  const cx = vy * wz - vz * wy;
  const cy = vz * wx - vx * wz;
  const cz = vx * wy - vy * wx;

  return ux * cx + uy * cy + uz * cz;
}

/**
 * Decompose each triangular prism between layers into 3 conformal tetrahedra
 * using Dompierre et al. (1999) minimum-vertex-ID diagonal orientation rule,
 * and validate/orient every tet so det(J) > 0 strictly.
 */
function subdividePrismsConformally(
  nodeCoords: Float32Array,
  surfaceTriangles: Uint32Array | number[],
  elements: Uint32Array,
  numBaseNodes: number,
  numBaseTriangles: number,
  numLayers: number,
): void {
  let elemPtr = 0;

  const emitOrientedTet = (a: number, b: number, c: number, d: number, layer: number, triIdx: number): void => {
    let detJ = signedTetJacobian(nodeCoords, a, b, c, d);
    if (!Number.isFinite(detJ) || Math.abs(detJ) <= 1e-24) {
      throw new Error(
        `BoundaryLayerExtruder: degenerate tetrahedron [${a}, ${b}, ${c}, ${d}] at layer ${layer}, triangle ${triIdx} (detJ=${detJ})`,
      );
    }
    if (detJ < 0.0) {
      // Swap last two vertices to enforce positive orientation det(J) > 0
      elements[elemPtr++] = a;
      elements[elemPtr++] = b;
      elements[elemPtr++] = d;
      elements[elemPtr++] = c;
      detJ = -detJ;
    } else {
      elements[elemPtr++] = a;
      elements[elemPtr++] = b;
      elements[elemPtr++] = c;
      elements[elemPtr++] = d;
    }
    if (!(detJ > 0.0)) {
      throw new Error(`BoundaryLayerExtruder: failed positive det(J) check for tet at layer ${layer}, tri ${triIdx}`);
    }
  };

  for (let layer = 0; layer < numLayers; layer++) {
    const bottomBase = layer * numBaseNodes;
    const topBase = (layer + 1) * numBaseNodes;

    for (let t = 0; t < numBaseTriangles; t++) {
      let i0 = surfaceTriangles[t * 3 + 0]!;
      let i1 = surfaceTriangles[t * 3 + 1]!;
      let i2 = surfaceTriangles[t * 3 + 2]!;

      if (i0 === i1 || i1 === i2 || i0 === i2) {
        throw new Error(
          `BoundaryLayerExtruder: degenerate base triangle ${t} with repeated vertices (${i0}, ${i1}, ${i2})`,
        );
      }

      // Cyclically permute (i0, i1, i2) preserving triangle orientation so i0 is minimum.
      // Because bottomBase < topBase, n0 = bottomBase + i0 is the global minimum vertex ID of the prism.
      if (i1 < i0 && i1 < i2) {
        const tmp = i0;
        i0 = i1;
        i1 = i2;
        i2 = tmp;
      } else if (i2 < i0 && i2 < i1) {
        const tmp = i0;
        i0 = i2;
        i2 = i1;
        i1 = tmp;
      }

      const n0 = bottomBase + i0;
      const n1 = bottomBase + i1;
      const n2 = bottomBase + i2;

      const m0 = topBase + i0;
      const m1 = topBase + i1;
      const m2 = topBase + i2;

      // Dompierre et al. (1999) minimum-vertex-ID rule:
      // Every vertical quad {n_u, n_v, m_v, m_u} receives diagonal (n_min(u,v), m_max(u,v)).
      // Quad (n0, n1) -> (n0, m1), Quad (n0, n2) -> (n0, m2),
      // Quad (n1, n2) -> (n1, m2) if n1 < n2, else (n2, m1).
      if (n1 < n2) {
        emitOrientedTet(n0, n1, n2, m2, layer, t);
        emitOrientedTet(n0, n1, m2, m1, layer, t);
        emitOrientedTet(n0, m0, m1, m2, layer, t);
      } else {
        emitOrientedTet(n0, n1, n2, m1, layer, t);
        emitOrientedTet(n0, n2, m2, m1, layer, t);
        emitOrientedTet(n0, m0, m1, m2, layer, t);
      }
    }
  }
}

/**
 * High-Performance Boundary Layer Inflation Extruder for Turbulent CFD & High-Stress FEA.
 * Extrudes structured prism layers from boundary triangles and decomposes them into conformal tetrahedra.
 */
export class BoundaryLayerExtruder {
  /**
   * Extrudes structured inflation layers from a triangular boundary surface.
   * Decomposes each triangular prism into 3 tetrahedra with consistent face orientation.
   */
  public static extrude(
    surfaceCoords: Float32Array | number[],
    surfaceTriangles: Uint32Array | number[],
    options: BoundaryLayerOptions = {},
  ): ExtrusionResult {
    const h1 = options.firstLayerHeight ?? 0.0005;
    const numLayers = options.numLayers ?? 3;
    const r = options.growthRatio ?? 1.2;

    const numBaseNodes = surfaceCoords.length / 3;
    const numBaseTriangles = surfaceTriangles.length / 3;

    const totalNodes = numBaseNodes * (numLayers + 1);
    const nodeCoords = new Float32Array(totalNodes * 3);
    const totalTets = numBaseTriangles * numLayers * 3;
    const elements = new Uint32Array(totalTets * 4);
    const layerNodeIndices: number[][] = [];
    for (let layer = 0; layer <= numLayers; layer++) {
      const base = layer * numBaseNodes;
      layerNodeIndices.push(Array.from({ length: numBaseNodes }, (_, i) => base + i));
    }

    const wasm = getDefaultWasmExports() as {
      memory?: WebAssembly.Memory;
      __new?: (size: number, id: number) => number;
      __pin?: (ptr: number) => number;
      __unpin?: (ptr: number) => void;
      extrudeBoundaryLayersWasm?: (
        surfCoordsPtr: number,
        surfTrisPtr: number,
        numBaseNodes: number,
        numBaseTris: number,
        numLayers: number,
        h1: number,
        growthRatio: number,
        normalsPtr: number,
        nodeCoordsOutPtr: number,
        elementsOutPtr: number,
      ) => void;
    } | null;

    if (
      wasm &&
      typeof wasm.extrudeBoundaryLayersWasm === "function" &&
      typeof wasm.__new === "function" &&
      wasm.memory instanceof WebAssembly.Memory
    ) {
      const surfCoordsBytes = surfaceCoords.length * 4;
      const surfTrisBytes = surfaceTriangles.length * 4;
      const normalsBytes = numBaseNodes * 3 * 4;
      const nodeCoordsBytes = nodeCoords.length * 4;
      const elementsBytes = elements.length * 4;
      const totalBytes = surfCoordsBytes + surfTrisBytes + normalsBytes + nodeCoordsBytes + elementsBytes + 32;

      const wasmAny = wasm as unknown as {
        atomicChunkAlloc?: (size: number) => number;
        atomicChunkFree?: (ptr: number) => void;
      };
      const useChunk = typeof wasmAny.atomicChunkAlloc === "function";
      const ptr = useChunk ? wasmAny.atomicChunkAlloc!(totalBytes) >>> 0 : wasm.__new(totalBytes, 0);
      if (!useChunk && typeof wasm.__pin === "function") wasm.__pin(ptr);
      try {
        const surfCoordsPtr = (ptr + 3) & ~3;
        const surfTrisPtr = surfCoordsPtr + surfCoordsBytes;
        const normalsPtr = surfTrisPtr + surfTrisBytes;
        const nodeCoordsOutPtr = normalsPtr + normalsBytes;
        const elementsOutPtr = nodeCoordsOutPtr + nodeCoordsBytes;

        const buf = wasm.memory.buffer;
        new Float32Array(buf, surfCoordsPtr, surfaceCoords.length).set(surfaceCoords);
        new Uint32Array(buf, surfTrisPtr, surfaceTriangles.length).set(surfaceTriangles);

        wasm.extrudeBoundaryLayersWasm(
          surfCoordsPtr,
          surfTrisPtr,
          numBaseNodes,
          numBaseTriangles,
          numLayers,
          h1,
          r,
          normalsPtr,
          nodeCoordsOutPtr,
          elementsOutPtr,
        );

        const outBuf = wasm.memory.buffer;
        nodeCoords.set(new Float32Array(outBuf, nodeCoordsOutPtr, nodeCoords.length));
      } finally {
        if (useChunk) wasmAny.atomicChunkFree?.(ptr);
        else if (typeof wasm.__unpin === "function") wasm.__unpin(ptr);
      }

      subdividePrismsConformally(nodeCoords, surfaceTriangles, elements, numBaseNodes, numBaseTriangles, numLayers);

      return {
        nodeCoords,
        elements,
        numNodes: totalNodes,
        numElements: totalTets,
        layerNodeIndices,
      };
    }

    // 1. Calculate vertex normals on the base surface
    const vertexNormals = new Float32Array(numBaseNodes * 3);
    for (let t = 0; t < numBaseTriangles; t++) {
      const n0 = surfaceTriangles[t * 3 + 0]! * 3;
      const n1 = surfaceTriangles[t * 3 + 1]! * 3;
      const n2 = surfaceTriangles[t * 3 + 2]! * 3;

      const ax = surfaceCoords[n1 + 0]! - surfaceCoords[n0 + 0]!;
      const ay = surfaceCoords[n1 + 1]! - surfaceCoords[n0 + 1]!;
      const az = surfaceCoords[n1 + 2]! - surfaceCoords[n0 + 2]!;

      const bx = surfaceCoords[n2 + 0]! - surfaceCoords[n0 + 0]!;
      const by = surfaceCoords[n2 + 1]! - surfaceCoords[n0 + 1]!;
      const bz = surfaceCoords[n2 + 2]! - surfaceCoords[n0 + 2]!;

      const nx = ay * bz - az * by;
      const ny = az * bx - ax * bz;
      const nz = ax * by - ay * bx;

      // Accumulate into vertex normals
      for (const idx of [n0, n1, n2]) {
        vertexNormals[idx + 0] = vertexNormals[idx + 0]! + nx;
        vertexNormals[idx + 1] = vertexNormals[idx + 1]! + ny;
        vertexNormals[idx + 2] = vertexNormals[idx + 2]! + nz;
      }
    }

    // Normalize vertex normals
    for (let i = 0; i < numBaseNodes; i++) {
      const idx = i * 3;
      const len = Math.hypot(vertexNormals[idx]!, vertexNormals[idx + 1]!, vertexNormals[idx + 2]!);
      if (len > 1e-12) {
        vertexNormals[idx + 0] = vertexNormals[idx + 0]! / len;
        vertexNormals[idx + 1] = vertexNormals[idx + 1]! / len;
        vertexNormals[idx + 2] = vertexNormals[idx + 2]! / len;
      } else {
        vertexNormals[idx + 2] = 1.0; // Fallback unit normal
      }
    }

    // 2. Generate layered node coordinates
    for (let i = 0; i < surfaceCoords.length; i++) {
      nodeCoords[i] = surfaceCoords[i]!;
    }

    let currentHeight = 0;
    let stepHeight = h1;

    for (let layer = 1; layer <= numLayers; layer++) {
      currentHeight += stepHeight;
      stepHeight *= r;

      const layerOffset = layer * numBaseNodes * 3;

      for (let i = 0; i < numBaseNodes; i++) {
        const baseIdx = i * 3;
        const targetIdx = layerOffset + baseIdx;

        const nx = vertexNormals[baseIdx + 0]!;
        const ny = vertexNormals[baseIdx + 1]!;
        const nz = vertexNormals[baseIdx + 2]!;

        nodeCoords[targetIdx + 0] = surfaceCoords[baseIdx + 0]! + nx * currentHeight;
        nodeCoords[targetIdx + 1] = surfaceCoords[baseIdx + 1]! + ny * currentHeight;
        nodeCoords[targetIdx + 2] = surfaceCoords[baseIdx + 2]! + nz * currentHeight;
      }
    }

    // 3. Decompose each triangular prism between layers into 3 conformal tetrahedra
    //    using Dompierre et al. (1999) minimum-vertex-ID rule with det(J) > 0 validation.
    subdividePrismsConformally(nodeCoords, surfaceTriangles, elements, numBaseNodes, numBaseTriangles, numLayers);

    return {
      nodeCoords,
      elements,
      numNodes: totalNodes,
      numElements: totalTets,
      layerNodeIndices,
    };
  }
}
