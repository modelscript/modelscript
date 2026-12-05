// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Bounding Volume Hierarchy (BVH) for Large Assemblies.
 *
 * Provides hierarchical spatial partitioning (AABB tree) over thousands of
 * assembly components for sub-millisecond frustum culling, raycast picking,
 * and spatial collision/clearance queries.
 */

import type { AABB } from "./clearance.js";

export interface BVHItem {
  id: number;
  aabb: AABB;
}

export interface BVHNode {
  aabb: AABB;
  left?: BVHNode | undefined;
  right?: BVHNode | undefined;
  items?: BVHItem[] | undefined;
}

export interface RaycastHit {
  id: number;
  distance: number;
  point: [number, number, number];
}

export interface FrustumPlane {
  normal: [number, number, number];
  distance: number;
}

interface BvhWasmExports {
  memory: { buffer: ArrayBuffer };
  __new(bytes: number, id: number): number;
  cad_bvh_tree_raycast?: (
    totalNodes: number,
    nodesPtr: number,
    rayOriginPtr: number,
    rayDirPtr: number,
    maxDist: number,
    hitOutPtr: number,
  ) => number;
  cad_bvh_raycast?: (
    n: number,
    aabbsPtr: number,
    idsPtr: number,
    rayOriginPtr: number,
    rayDirPtr: number,
    maxDist: number,
    hitOutPtr: number,
  ) => number;
}

let bvhWasmScratch: {
  wasm: BvhWasmExports;
  capItems: number;
  capNodes: number;
  aabbsPtr: number;
  idsPtr: number;
  nodesPtr: number;
  rayOriginPtr: number;
  rayDirPtr: number;
  hitOutPtr: number;
} | null = null;

function ensureBvhWasmScratch(wasm: BvhWasmExports, nItems: number, nNodes: number = 0) {
  const reqItems = Math.max(nItems, 64);
  const reqNodes = Math.max(nNodes, 64);
  if (
    bvhWasmScratch &&
    bvhWasmScratch.wasm === wasm &&
    bvhWasmScratch.capItems >= reqItems &&
    bvhWasmScratch.capNodes >= reqNodes
  ) {
    return bvhWasmScratch;
  }
  const alloc = (bytes: number): number => wasm.__new(bytes, 0);
  const capItems = Math.max(reqItems, bvhWasmScratch ? bvhWasmScratch.capItems * 2 : 256);
  const capNodes = Math.max(reqNodes, bvhWasmScratch ? bvhWasmScratch.capNodes * 2 : 512);
  bvhWasmScratch = {
    wasm,
    capItems,
    capNodes,
    aabbsPtr: alloc(capItems * 6 * 8),
    idsPtr: alloc(capItems * 4),
    nodesPtr: alloc(capNodes * 64),
    rayOriginPtr: alloc(3 * 8),
    rayDirPtr: alloc(3 * 8),
    hitOutPtr: alloc(4 * 8),
  };
  return bvhWasmScratch;
}

export class AssemblyBVH {
  readonly root: BVHNode;
  readonly totalItems: number;
  readonly totalNodes: number;
  readonly depth: number;
  readonly flatAABBs: Float64Array;
  readonly flatItemIds: Int32Array;
  readonly flatNodes: Float64Array;
  private readonly itemIdsAreInt32: boolean;

  constructor(items: BVHItem[], maxLeafSize = 4) {
    this.totalItems = items.length;
    this.itemIdsAreInt32 = items.every(
      (it) => typeof it.id === "number" && Number.isInteger(it.id) && it.id >= 0 && it.id <= 0x7fffffff,
    );
    let maxDepth = 0;

    const build = (subset: BVHItem[], currentDepth: number): BVHNode => {
      if (currentDepth > maxDepth) maxDepth = currentDepth;

      const nodeAABB = computeEnclosingAABB(subset);

      if (subset.length <= maxLeafSize) {
        return {
          aabb: nodeAABB,
          items: subset,
        };
      }

      // Find longest axis
      const dx = nodeAABB.max[0] - nodeAABB.min[0];
      const dy = nodeAABB.max[1] - nodeAABB.min[1];
      const dz = nodeAABB.max[2] - nodeAABB.min[2];

      let axis = 0;
      if (dy > dx && dy >= dz) axis = 1;
      else if (dz > dx && dz >= dy) axis = 2;

      // Sort by centroid along the longest axis
      subset.sort((a, b) => {
        const ca = 0.5 * (a.aabb.min[axis]! + a.aabb.max[axis]!);
        const cb = 0.5 * (b.aabb.min[axis]! + b.aabb.max[axis]!);
        return ca - cb;
      });

      const mid = Math.floor(subset.length / 2);
      const leftItems = subset.slice(0, mid);
      const rightItems = subset.slice(mid);

      return {
        aabb: nodeAABB,
        left: build(leftItems, currentDepth + 1),
        right: build(rightItems, currentDepth + 1),
      };
    };

    if (items.length === 0) {
      this.root = {
        aabb: { min: [0, 0, 0], max: [0, 0, 0] },
        items: [],
      };
      this.depth = 0;
      this.totalNodes = 0;
      this.flatAABBs = new Float64Array(0);
      this.flatItemIds = new Int32Array(0);
      this.flatNodes = new Float64Array(0);
    } else {
      this.root = build([...items], 1);
      this.depth = maxDepth;
      this.flatAABBs = new Float64Array(items.length * 6);
      this.flatItemIds = new Int32Array(items.length);
      for (let i = 0; i < items.length; i++) {
        const item = items[i]!;
        const off = i * 6;
        this.flatAABBs[off] = item.aabb.min[0];
        this.flatAABBs[off + 1] = item.aabb.min[1];
        this.flatAABBs[off + 2] = item.aabb.min[2];
        this.flatAABBs[off + 3] = item.aabb.max[0];
        this.flatAABBs[off + 4] = item.aabb.max[1];
        this.flatAABBs[off + 5] = item.aabb.max[2];
        this.flatItemIds[i] = item.id;
      }

      // Pre-compute 64-byte binary BVH nodes for zero-allocation WASM tree raycasting.
      // WASM `cad_bvh_tree_raycast` tests one item per leaf node (`itemId` at offset +56),
      // so expand any multi-item leaf (`maxLeafSize > 1`) into a binary subtree of 1-item leaves.
      const toUnitLeafTree = (n: BVHNode): BVHNode => {
        if (!n.items) {
          return {
            aabb: n.aabb,
            left: n.left ? toUnitLeafTree(n.left) : undefined,
            right: n.right ? toUnitLeafTree(n.right) : undefined,
          };
        }
        if (n.items.length <= 1) {
          const single = n.items[0];
          return {
            aabb: single ? single.aabb : n.aabb,
            items: n.items,
          };
        }
        const mid = Math.floor(n.items.length / 2);
        const leftItems = n.items.slice(0, mid);
        const rightItems = n.items.slice(mid);
        return {
          aabb: n.aabb,
          left: toUnitLeafTree({ aabb: computeEnclosingAABB(leftItems), items: leftItems }),
          right: toUnitLeafTree({ aabb: computeEnclosingAABB(rightItems), items: rightItems }),
        };
      };

      const flatRoot = toUnitLeafTree(this.root);
      let nodeCount = 0;
      const countNodes = (n: BVHNode) => {
        nodeCount++;
        if (n.left) countNodes(n.left);
        if (n.right) countNodes(n.right);
      };
      countNodes(flatRoot);
      this.totalNodes = nodeCount;

      const nodeBuf = new ArrayBuffer(nodeCount * 64);
      const nodeF64 = new Float64Array(nodeBuf);
      const nodeI32 = new Int32Array(nodeBuf);

      let nextIdx = 0;
      const flatten = (n: BVHNode): number => {
        const idx = nextIdx++;
        const f64Off = idx * 8;
        const i32Off = idx * 16;
        nodeF64[f64Off + 0] = n.aabb.min[0];
        nodeF64[f64Off + 1] = n.aabb.min[1];
        nodeF64[f64Off + 2] = n.aabb.min[2];
        nodeF64[f64Off + 3] = n.aabb.max[0];
        nodeF64[f64Off + 4] = n.aabb.max[1];
        nodeF64[f64Off + 5] = n.aabb.max[2];

        if (n.items) {
          nodeI32[i32Off + 12] = -1; // leftChild
          nodeI32[i32Off + 13] = -1; // rightChild
          nodeI32[i32Off + 14] = n.items[0]?.id ?? -1; // itemId
          nodeI32[i32Off + 15] = n.items.length; // itemCount
        } else {
          const leftIdx = n.left ? flatten(n.left) : -1;
          const rightIdx = n.right ? flatten(n.right) : -1;
          nodeI32[i32Off + 12] = leftIdx;
          nodeI32[i32Off + 13] = rightIdx;
          nodeI32[i32Off + 14] = -1;
          nodeI32[i32Off + 15] = 0;
        }
        return idx;
      };
      flatten(flatRoot);
      this.flatNodes = nodeF64;
    }
  }

  /**
   * Incrementally refits the BVH in-place after moving/articulated parts change poses.
   * Updates leaf item AABBs, propagates bounds bottom-up through `root`, and refreshes
   * `flatAABBs` and `flatNodes` without reallocating the tree structure.
   */
  refit(updatedBounds: ReadonlyMap<number, AABB> | ((id: number) => AABB | null | undefined)): void {
    if (this.totalItems === 0) return;

    const lookup = typeof updatedBounds === "function" ? updatedBounds : (id: number) => updatedBounds.get(id) ?? null;

    // 1. Update flatAABBs buffer in-place
    for (let i = 0; i < this.totalItems; i++) {
      const id = this.flatItemIds[i]!;
      const next = lookup(id);
      if (!next) continue;
      const off = i * 6;
      this.flatAABBs[off] = next.min[0];
      this.flatAABBs[off + 1] = next.min[1];
      this.flatAABBs[off + 2] = next.min[2];
      this.flatAABBs[off + 3] = next.max[0];
      this.flatAABBs[off + 4] = next.max[1];
      this.flatAABBs[off + 5] = next.max[2];
    }

    // 2. Bottom-up refit of JS BVH tree
    const refitNode = (node: BVHNode): void => {
      if (node.items) {
        if (node.items.length === 0) return;
        let minX = Infinity;
        let minY = Infinity;
        let minZ = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        let maxZ = -Infinity;
        for (let i = 0; i < node.items.length; i++) {
          const item = node.items[i]!;
          const next = lookup(item.id);
          if (next) {
            item.aabb = {
              min: [next.min[0], next.min[1], next.min[2]],
              max: [next.max[0], next.max[1], next.max[2]],
            };
          }
          const b = item.aabb;
          if (b.min[0] < minX) minX = b.min[0];
          if (b.min[1] < minY) minY = b.min[1];
          if (b.min[2] < minZ) minZ = b.min[2];
          if (b.max[0] > maxX) maxX = b.max[0];
          if (b.max[1] > maxY) maxY = b.max[1];
          if (b.max[2] > maxZ) maxZ = b.max[2];
        }
        node.aabb = { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
        return;
      }

      if (node.left) refitNode(node.left);
      if (node.right) refitNode(node.right);
      if (node.left && node.right) {
        const l = node.left.aabb;
        const r = node.right.aabb;
        node.aabb = {
          min: [Math.min(l.min[0], r.min[0]), Math.min(l.min[1], r.min[1]), Math.min(l.min[2], r.min[2])],
          max: [Math.max(l.max[0], r.max[0]), Math.max(l.max[1], r.max[1]), Math.max(l.max[2], r.max[2])],
        };
      } else if (node.left) {
        node.aabb = { min: [...node.left.aabb.min], max: [...node.left.aabb.max] };
      } else if (node.right) {
        node.aabb = { min: [...node.right.aabb.min], max: [...node.right.aabb.max] };
      }
    };
    refitNode(this.root);

    // 3. Bottom-up refit of 64-byte flatNodes buffer (preorder indices guarantee children > parent)
    if (this.totalNodes > 0) {
      const nodeF64 = this.flatNodes;
      const nodeI32 = new Int32Array(nodeF64.buffer, nodeF64.byteOffset, this.totalNodes * 16);
      for (let idx = this.totalNodes - 1; idx >= 0; idx--) {
        const f64Off = idx * 8;
        const i32Off = idx * 16;
        const leftIdx = nodeI32[i32Off + 12]!;
        const rightIdx = nodeI32[i32Off + 13]!;
        if (leftIdx < 0 && rightIdx < 0) {
          const itemId = nodeI32[i32Off + 14]!;
          const next = itemId >= 0 ? lookup(itemId) : null;
          if (next) {
            nodeF64[f64Off + 0] = next.min[0];
            nodeF64[f64Off + 1] = next.min[1];
            nodeF64[f64Off + 2] = next.min[2];
            nodeF64[f64Off + 3] = next.max[0];
            nodeF64[f64Off + 4] = next.max[1];
            nodeF64[f64Off + 5] = next.max[2];
          }
        } else if (leftIdx >= 0 && rightIdx >= 0) {
          const lOff = leftIdx * 8;
          const rOff = rightIdx * 8;
          nodeF64[f64Off + 0] = Math.min(nodeF64[lOff + 0]!, nodeF64[rOff + 0]!);
          nodeF64[f64Off + 1] = Math.min(nodeF64[lOff + 1]!, nodeF64[rOff + 1]!);
          nodeF64[f64Off + 2] = Math.min(nodeF64[lOff + 2]!, nodeF64[rOff + 2]!);
          nodeF64[f64Off + 3] = Math.max(nodeF64[lOff + 3]!, nodeF64[rOff + 3]!);
          nodeF64[f64Off + 4] = Math.max(nodeF64[lOff + 4]!, nodeF64[rOff + 4]!);
          nodeF64[f64Off + 5] = Math.max(nodeF64[lOff + 5]!, nodeF64[rOff + 5]!);
        } else {
          const cOff = (leftIdx >= 0 ? leftIdx : rightIdx) * 8;
          for (let k = 0; k < 6; k++) {
            nodeF64[f64Off + k] = nodeF64[cOff + k]!;
          }
        }
      }
    }
  }

  /**
   * Culls instances against camera view frustum planes.
   * Returns list of visible item IDs.
   */
  queryFrustum(planes: FrustumPlane[]): number[] {
    const visibleIds: number[] = [];

    const traverse = (node: BVHNode) => {
      // Test AABB against all frustum planes
      for (let i = 0; i < planes.length; i++) {
        const plane = planes[i]!;
        // p-vertex (point on AABB furthest in the direction of the plane normal)
        const px = plane.normal[0] >= 0 ? node.aabb.max[0] : node.aabb.min[0];
        const py = plane.normal[1] >= 0 ? node.aabb.max[1] : node.aabb.min[1];
        const pz = plane.normal[2] >= 0 ? node.aabb.max[2] : node.aabb.min[2];

        if (px * plane.normal[0] + py * plane.normal[1] + pz * plane.normal[2] + plane.distance < 0) {
          // Completely outside this plane -> prune entire sub-tree
          return;
        }
      }

      if (node.items) {
        for (const item of node.items) {
          let itemVisible = true;
          for (let i = 0; i < planes.length; i++) {
            const plane = planes[i]!;
            const px = plane.normal[0] >= 0 ? item.aabb.max[0] : item.aabb.min[0];
            const py = plane.normal[1] >= 0 ? item.aabb.max[1] : item.aabb.min[1];
            const pz = plane.normal[2] >= 0 ? item.aabb.max[2] : item.aabb.min[2];
            if (px * plane.normal[0] + py * plane.normal[1] + pz * plane.normal[2] + plane.distance < 0) {
              itemVisible = false;
              break;
            }
          }
          if (itemVisible) {
            visibleIds.push(item.id);
          }
        }
      } else {
        if (node.left) traverse(node.left);
        if (node.right) traverse(node.right);
      }
    };

    traverse(this.root);
    return visibleIds;
  }

  /**
   * Query all items intersecting the given query AABB.
   */
  queryAABB(queryBox: AABB): number[] {
    const hits: number[] = [];

    const traverse = (node: BVHNode) => {
      if (!intersectAABB(node.aabb, queryBox)) return;

      if (node.items) {
        for (const item of node.items) {
          if (intersectAABB(item.aabb, queryBox)) {
            hits.push(item.id);
          }
        }
      } else {
        if (node.left) traverse(node.left);
        if (node.right) traverse(node.right);
      }
    };

    traverse(this.root);
    return hits;
  }

  /**
   * Performs an accelerated O(log N) raycast against all AABB boxes in the tree.
   * Returns closest hit item and intersection point.
   */
  raycast(
    rayOrigin: [number, number, number],
    rayDir: [number, number, number],
    maxDist: number = Infinity,
  ): RaycastHit | null {
    // Normalize direction
    const len = Math.hypot(rayDir[0], rayDir[1], rayDir[2]);
    if (len === 0) return null;
    const dir: [number, number, number] = [rayDir[0] / len, rayDir[1] / len, rayDir[2] / len];

    // Perform accelerated O(log N) raycast in WASM when available (or fallback to flat scan / TS)
    const wasm =
      typeof globalThis !== "undefined"
        ? ((globalThis as { __modelscript_wasm_exports__?: BvhWasmExports | undefined }).__modelscript_wasm_exports__ ??
          null)
        : null;
    if (this.itemIdsAreInt32 && this.totalItems > 0 && wasm) {
      if (typeof wasm.cad_bvh_tree_raycast === "function" && this.totalNodes > 0) {
        const sc = ensureBvhWasmScratch(wasm, this.totalItems, this.totalNodes);
        const buf = wasm.memory.buffer as ArrayBuffer;
        new Float64Array(buf, sc.nodesPtr, this.totalNodes * 8).set(this.flatNodes);
        const o = new Float64Array(buf, sc.rayOriginPtr, 3);
        o[0] = rayOrigin[0];
        o[1] = rayOrigin[1];
        o[2] = rayOrigin[2];
        const d = new Float64Array(buf, sc.rayDirPtr, 3);
        d[0] = dir[0];
        d[1] = dir[1];
        d[2] = dir[2];

        const hitId: number = wasm.cad_bvh_tree_raycast(
          this.totalNodes,
          sc.nodesPtr,
          sc.rayOriginPtr,
          sc.rayDirPtr,
          Number.isFinite(maxDist) ? maxDist : 1e30,
          sc.hitOutPtr,
        );
        if (hitId < 0) return null;
        const hitOut = new Float64Array(wasm.memory.buffer, sc.hitOutPtr, 4);
        return {
          id: hitId,
          distance: hitOut[0]!,
          point: [hitOut[1]!, hitOut[2]!, hitOut[3]!],
        };
      } else if (this.depth <= 1 && typeof wasm.cad_bvh_raycast === "function") {
        const n = this.totalItems;
        const sc = ensureBvhWasmScratch(wasm, n, 0);
        const buf = wasm.memory.buffer as ArrayBuffer;
        new Float64Array(buf, sc.aabbsPtr, n * 6).set(this.flatAABBs);
        new Int32Array(buf, sc.idsPtr, n).set(this.flatItemIds);
        const o = new Float64Array(buf, sc.rayOriginPtr, 3);
        o[0] = rayOrigin[0];
        o[1] = rayOrigin[1];
        o[2] = rayOrigin[2];
        const d = new Float64Array(buf, sc.rayDirPtr, 3);
        d[0] = dir[0];
        d[1] = dir[1];
        d[2] = dir[2];

        const hitId: number = wasm.cad_bvh_raycast(
          n,
          sc.aabbsPtr,
          sc.idsPtr,
          sc.rayOriginPtr,
          sc.rayDirPtr,
          Number.isFinite(maxDist) ? maxDist : 1e30,
          sc.hitOutPtr,
        );
        if (hitId < 0) return null;
        const hitOut = new Float64Array(wasm.memory.buffer, sc.hitOutPtr, 4);
        return {
          id: hitId,
          distance: hitOut[0]!,
          point: [hitOut[1]!, hitOut[2]!, hitOut[3]!],
        };
      }
    }

    let closestHit: RaycastHit | null = null;
    let closestDist = maxDist;

    const traverse = (node: BVHNode) => {
      const boxHit = intersectRayAABB(rayOrigin, dir, node.aabb);
      if (!boxHit || Math.max(0, boxHit.tMin) > closestDist) return;

      if (node.items) {
        for (const item of node.items) {
          const itemHit = intersectRayAABB(rayOrigin, dir, item.aabb);
          if (itemHit && itemHit.tMax >= 0) {
            const hitDist = Math.max(0, itemHit.tMin);
            if (hitDist < closestDist) {
              closestDist = hitDist;
              closestHit = {
                id: item.id,
                distance: closestDist,
                point: [
                  rayOrigin[0] + dir[0] * closestDist,
                  rayOrigin[1] + dir[1] * closestDist,
                  rayOrigin[2] + dir[2] * closestDist,
                ],
              };
            }
          }
        }
      } else {
        // Traverse closer child first
        const leftHit = node.left ? intersectRayAABB(rayOrigin, dir, node.left.aabb) : null;
        const rightHit = node.right ? intersectRayAABB(rayOrigin, dir, node.right.aabb) : null;
        const leftDist = leftHit ? Math.max(0, leftHit.tMin) : Infinity;
        const rightDist = rightHit ? Math.max(0, rightHit.tMin) : Infinity;

        if (leftDist < rightDist) {
          if (node.left && leftDist <= closestDist) traverse(node.left);
          if (node.right && rightDist <= closestDist) traverse(node.right);
        } else {
          if (node.right && rightDist <= closestDist) traverse(node.right);
          if (node.left && leftDist <= closestDist) traverse(node.left);
        }
      }
    };

    traverse(this.root);
    return closestHit;
  }
}

/**
 * Computes enclosing AABB for an array of BVH items.
 */
function computeEnclosingAABB(items: BVHItem[]): AABB {
  if (items.length === 0) {
    return { min: [0, 0, 0], max: [0, 0, 0] };
  }

  let minX = items[0]!.aabb.min[0],
    minY = items[0]!.aabb.min[1],
    minZ = items[0]!.aabb.min[2];
  let maxX = items[0]!.aabb.max[0],
    maxY = items[0]!.aabb.max[1],
    maxZ = items[0]!.aabb.max[2];

  for (let i = 1; i < items.length; i++) {
    const box = items[i]!.aabb;
    if (box.min[0] < minX) minX = box.min[0];
    if (box.min[1] < minY) minY = box.min[1];
    if (box.min[2] < minZ) minZ = box.min[2];
    if (box.max[0] > maxX) maxX = box.max[0];
    if (box.max[1] > maxY) maxY = box.max[1];
    if (box.max[2] > maxZ) maxZ = box.max[2];
  }

  return { min: [minX, minY, minZ], max: [maxX, maxY, maxZ] };
}

/**
 * Checks if two AABBs overlap.
 */
function intersectAABB(a: AABB, b: AABB): boolean {
  return (
    a.min[0] <= b.max[0] &&
    a.max[0] >= b.min[0] &&
    a.min[1] <= b.max[1] &&
    a.max[1] >= b.min[1] &&
    a.min[2] <= b.max[2] &&
    a.max[2] >= b.min[2]
  );
}

/**
 * Ray-AABB intersection via slab method.
 */
function intersectRayAABB(
  origin: [number, number, number],
  dir: [number, number, number],
  box: AABB,
): { tMin: number; tMax: number } | null {
  let tMin = -Infinity;
  let tMax = Infinity;

  for (let i = 0; i < 3; i++) {
    const invD = 1.0 / (Math.abs(dir[i]!) > 1e-9 ? dir[i]! : 1e-9 * (dir[i]! >= 0 ? 1 : -1));
    let t0 = (box.min[i]! - origin[i]!) * invD;
    let t1 = (box.max[i]! - origin[i]!) * invD;

    if (invD < 0) {
      const tmp = t0;
      t0 = t1;
      t1 = tmp;
    }

    tMin = t0 > tMin ? t0 : tMin;
    tMax = t1 < tMax ? t1 : tMax;

    if (tMax < tMin) return null;
  }

  if (tMax < 0) return null;

  return { tMin, tMax };
}
