// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Linear-Memory SoA Binary Indexes (B+Tree & Packed STR R-Tree),
 * Checksum Kernels, and Bulk TypedArray Endian Swappers for `@modelscript/dsl`.
 */

import type { BinaryScalarKind, Endianness } from "../../dsl/codec-types.js";

export interface BinaryRandomAccessReader {
  readonly byteLength: number;
  read(offset: number, length: number): Uint8Array | Promise<Uint8Array>;
}

// ---------------------------------------------------------------------------
// 1. Checksum Kernels (CRC-16/MODBUS, CRC-32, Adler-32, USTAR, Sum-32)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    t[i] = c >>> 0;
  }
  return t;
})();

const CRC16_MODBUS_TABLE = (() => {
  const t = new Uint16Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? (c >>> 1) ^ 0xa001 : c >>> 1;
    }
    t[i] = c & 0xffff;
  }
  return t;
})();

export function computeCrc16Modbus(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let crc = 0xffff;
  const hi = Math.min(bytes.length, end);
  for (let i = Math.max(0, start); i < hi; i++) {
    crc = ((crc >>> 8) ^ CRC16_MODBUS_TABLE[(crc ^ bytes[i]!) & 0xff]!) & 0xffff;
  }
  return crc;
}

export function computeCrc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let crc = 0xffffffff;
  const hi = Math.min(bytes.length, end);
  for (let i = Math.max(0, start); i < hi; i++) {
    crc = (CRC32_TABLE[(crc ^ bytes[i]!) & 0xff]! ^ (crc >>> 8)) >>> 0;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

export function computeAdler32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let a = 1;
  let b = 0;
  const hi = Math.min(bytes.length, end);
  for (let i = Math.max(0, start); i < hi; i++) {
    a = (a + bytes[i]!) % 65521;
    b = (b + a) % 65521;
  }
  return ((b << 16) | a) >>> 0;
}

export function computeUstarChecksum(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let sum = 0;
  const lo = Math.max(0, start);
  const hi = Math.min(bytes.length, end);
  for (let i = lo; i < hi; i++) {
    const rel = i - lo;
    sum += rel >= 148 && rel < 156 ? 32 : bytes[i]!;
  }
  return sum >>> 0;
}

export function computeSum32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let sum = 0;
  const hi = Math.min(bytes.length, end);
  for (let i = Math.max(0, start); i < hi; i++) {
    sum = (sum + bytes[i]!) >>> 0;
  }
  return sum >>> 0;
}

// ---------------------------------------------------------------------------
// 2. Bulk TypedArray Endian Read/Write
// ---------------------------------------------------------------------------

export type TypedArrayResult =
  | Uint8Array
  | Int8Array
  | Uint16Array
  | Int16Array
  | Uint32Array
  | Int32Array
  | BigUint64Array
  | BigInt64Array
  | Float32Array
  | Float64Array;

export function scalarSizeBytes(scalar: BinaryScalarKind): number {
  switch (scalar) {
    case "u8":
    case "i8":
      return 1;
    case "u16":
    case "i16":
      return 2;
    case "u32":
    case "i32":
    case "f32":
      return 4;
    case "u64":
    case "i64":
    case "f64":
      return 8;
  }
}

function swapBytesInPlace(buf: Uint8Array, elemSize: number): void {
  if (elemSize === 2) {
    for (let i = 0; i + 1 < buf.length; i += 2) {
      const t = buf[i]!;
      buf[i] = buf[i + 1]!;
      buf[i + 1] = t;
    }
  } else if (elemSize === 4) {
    for (let i = 0; i + 3 < buf.length; i += 4) {
      const a = buf[i]!;
      const b = buf[i + 1]!;
      buf[i] = buf[i + 3]!;
      buf[i + 1] = buf[i + 2]!;
      buf[i + 2] = b;
      buf[i + 3] = a;
    }
  } else if (elemSize === 8) {
    for (let i = 0; i + 7 < buf.length; i += 8) {
      for (let k = 0; k < 4; k++) {
        const t = buf[i + k]!;
        buf[i + k] = buf[i + 7 - k]!;
        buf[i + 7 - k] = t;
      }
    }
  }
}

export function readTypedArrayBulk(
  bytes: Uint8Array,
  offset: number,
  scalar: BinaryScalarKind,
  count: number,
  endian: Endianness,
): TypedArrayResult {
  const elemSize = scalarSizeBytes(scalar);
  const byteLen = count * elemSize;
  if (offset < 0 || offset + byteLen > bytes.byteLength) {
    throw new RangeError(
      `readTypedArrayBulk out of bounds: need ${byteLen} bytes at ${offset}, have ${bytes.byteLength}`,
    );
  }
  const copy = bytes.slice(offset, offset + byteLen);
  if (endian === "be" && elemSize > 1) {
    swapBytesInPlace(copy, elemSize);
  }
  switch (scalar) {
    case "u8":
      return new Uint8Array(copy.buffer);
    case "i8":
      return new Int8Array(copy.buffer);
    case "u16":
      return new Uint16Array(copy.buffer);
    case "i16":
      return new Int16Array(copy.buffer);
    case "u32":
      return new Uint32Array(copy.buffer);
    case "i32":
      return new Int32Array(copy.buffer);
    case "u64":
      return new BigUint64Array(copy.buffer);
    case "i64":
      return new BigInt64Array(copy.buffer);
    case "f32":
      return new Float32Array(copy.buffer);
    case "f64":
      return new Float64Array(copy.buffer);
  }
}

export function writeTypedArrayBulk(
  values: ArrayLike<number | bigint> | TypedArrayResult,
  scalar: BinaryScalarKind,
  endian: Endianness,
): Uint8Array {
  let typed: TypedArrayResult;
  switch (scalar) {
    case "u8":
      typed = values instanceof Uint8Array ? values : Uint8Array.from(values as ArrayLike<number>);
      break;
    case "i8":
      typed = values instanceof Int8Array ? values : Int8Array.from(values as ArrayLike<number>);
      break;
    case "u16":
      typed = values instanceof Uint16Array ? values : Uint16Array.from(values as ArrayLike<number>);
      break;
    case "i16":
      typed = values instanceof Int16Array ? values : Int16Array.from(values as ArrayLike<number>);
      break;
    case "u32":
      typed = values instanceof Uint32Array ? values : Uint32Array.from(values as ArrayLike<number>);
      break;
    case "i32":
      typed = values instanceof Int32Array ? values : Int32Array.from(values as ArrayLike<number>);
      break;
    case "u64":
      typed =
        values instanceof BigUint64Array
          ? values
          : BigUint64Array.from(Array.from(values as ArrayLike<number | bigint>, (v) => BigInt(v)));
      break;
    case "i64":
      typed =
        values instanceof BigInt64Array
          ? values
          : BigInt64Array.from(Array.from(values as ArrayLike<number | bigint>, (v) => BigInt(v)));
      break;
    case "f32":
      typed = values instanceof Float32Array ? values : Float32Array.from(values as ArrayLike<number>);
      break;
    case "f64":
      typed = values instanceof Float64Array ? values : Float64Array.from(values as ArrayLike<number>);
      break;
  }
  const raw = new Uint8Array(typed.buffer, typed.byteOffset, typed.byteLength).slice();
  const elemSize = scalarSizeBytes(scalar);
  if (endian === "be" && elemSize > 1) {
    swapBytesInPlace(raw, elemSize);
  }
  return raw;
}

// ---------------------------------------------------------------------------
// 3. Linear-Memory SoA B+Tree Index + On-Disk Page Traverser
// ---------------------------------------------------------------------------

export class LinearBTreeIndex<K extends number | string = number> {
  readonly order: number;
  private numKeys: Float64Array = new Float64Array(0);
  private strKeys: string[] = [];
  private isStringMode = false;
  private values: Int32Array = new Int32Array(0);
  private separators: Float64Array = new Float64Array(0);
  private strSeparators: string[] = [];
  private blockCount = 0;

  constructor(order = 64) {
    this.order = Math.max(4, order);
  }

  get size(): number {
    return this.values.length;
  }

  build(keys: readonly K[], values: readonly number[]): this {
    if (keys.length !== values.length) {
      throw new Error(`LinearBTreeIndex: keys (${keys.length}) and values (${values.length}) length mismatch.`);
    }
    const n = keys.length;
    if (n === 0) {
      this.numKeys = new Float64Array(0);
      this.strKeys = [];
      this.values = new Int32Array(0);
      this.separators = new Float64Array(0);
      this.strSeparators = [];
      this.blockCount = 0;
      return this;
    }

    this.isStringMode = typeof keys[0] === "string";
    const perm = Array.from({ length: n }, (_, i) => i);
    if (this.isStringMode) {
      perm.sort((a, b) => {
        const sa = String(keys[a]!);
        const sb = String(keys[b]!);
        return sa < sb ? -1 : sa > sb ? 1 : 0;
      });
      this.strKeys = perm.map((idx) => String(keys[idx]!));
      this.numKeys = new Float64Array(0);
    } else {
      perm.sort((a, b) => Number(keys[a]!) - Number(keys[b]!));
      this.numKeys = new Float64Array(n);
      for (let i = 0; i < n; i++) this.numKeys[i] = Number(keys[perm[i]!]!);
      this.strKeys = [];
    }

    this.values = new Int32Array(n);
    for (let i = 0; i < n; i++) this.values[i] = Math.trunc(values[perm[i]!]!);

    // Build cache-line-friendly B+Tree leaf-block fence directory (stride = order)
    this.blockCount = Math.ceil(n / this.order);
    if (this.isStringMode) {
      this.strSeparators = new Array<string>(this.blockCount);
      for (let b = 0; b < this.blockCount; b++) {
        this.strSeparators[b] = this.strKeys[b * this.order]!;
      }
      this.separators = new Float64Array(0);
    } else {
      this.separators = new Float64Array(this.blockCount);
      for (let b = 0; b < this.blockCount; b++) {
        this.separators[b] = this.numKeys[b * this.order]!;
      }
      this.strSeparators = [];
    }
    return this;
  }

  private compareKeyAt(index: number, target: K): number {
    if (this.isStringMode) {
      const k = this.strKeys[index]!;
      const t = String(target);
      return k < t ? -1 : k > t ? 1 : 0;
    }
    const k = this.numKeys[index]!;
    const t = Number(target);
    return k < t ? -1 : k > t ? 1 : 0;
  }

  lowerBound(key: K): number {
    const n = this.values.length;
    if (n === 0) return 0;

    // Coarse binary search over B+Tree fence pointers
    let blo = 0;
    let bhi = this.blockCount - 1;
    while (blo < bhi) {
      const mid = (blo + bhi + 1) >>> 1;
      const cmp = this.isStringMode
        ? this.strSeparators[mid]! < String(key)
          ? -1
          : this.strSeparators[mid]! > String(key)
            ? 1
            : 0
        : this.separators[mid]! < Number(key)
          ? -1
          : this.separators[mid]! > Number(key)
            ? 1
            : 0;
      if (cmp <= 0) blo = mid;
      else bhi = mid - 1;
    }

    let lo = blo * this.order;
    let hi = Math.min(n, (blo + 1) * this.order);
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.compareKeyAt(mid, key) < 0) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  get(key: K): number | undefined {
    const idx = this.lowerBound(key);
    if (idx < this.values.length && this.compareKeyAt(idx, key) === 0) {
      return this.values[idx]!;
    }
    return undefined;
  }

  range(minKey: K, maxKey: K): number[] {
    const out: number[] = [];
    let idx = this.lowerBound(minKey);
    while (idx < this.values.length && this.compareKeyAt(idx, maxKey) <= 0) {
      out.push(this.values[idx]!);
      idx++;
    }
    return out;
  }
}

export interface OnDiskBTreeNode<K> {
  isLeaf: boolean;
  keys: K[];
  values?: number[];
  childOffsets?: number[];
}

/**
 * Lazy out-of-core B+Tree page traverser over `BinaryRandomAccessReader`.
 */
export async function traverseOnDiskBTree<K extends number | string>(
  reader: BinaryRandomAccessReader,
  rootOffset: number,
  pageSize: number,
  parseNode: (pageBytes: Uint8Array) => OnDiskBTreeNode<K>,
  targetKey: K,
): Promise<{ found: boolean; value?: number; visitedPages: number }> {
  let offset = rootOffset;
  let visitedPages = 0;
  const maxDepth = 32;

  while (visitedPages < maxDepth) {
    const len = Math.min(pageSize, Math.max(0, reader.byteLength - offset));
    if (len <= 0) break;
    const page = await reader.read(offset, len);
    visitedPages++;
    const node = parseNode(page);

    if (node.isLeaf) {
      for (let i = 0; i < node.keys.length; i++) {
        if (node.keys[i] === targetKey) {
          return { found: true, ...(node.values?.[i] !== undefined ? { value: node.values[i] } : {}), visitedPages };
        }
      }
      return { found: false, visitedPages };
    }

    const children = node.childOffsets ?? [];
    if (children.length === 0) return { found: false, visitedPages };
    let childIdx = 0;
    while (childIdx < node.keys.length && targetKey >= node.keys[childIdx]!) {
      childIdx++;
    }
    offset = children[Math.min(childIdx, children.length - 1)]!;
  }

  return { found: false, visitedPages };
}

// ---------------------------------------------------------------------------
// 4. Linear-Memory Packed STR R-Tree (2D & 3D)
// ---------------------------------------------------------------------------

export interface SpatialBox {
  index: number;
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
  minZ?: number;
  maxZ?: number;
}

export class LinearRTreeIndex {
  readonly dimensions: 2 | 3;
  readonly nodeCapacity: number;

  // Flat SoA node arrays: nodes [0..nodeCount-1] where leaves occupy the first leafNodeCount entries
  private nodeCount = 0;
  private itemCount = 0;
  private minX = new Float64Array(0);
  private minY = new Float64Array(0);
  private minZ = new Float64Array(0);
  private maxX = new Float64Array(0);
  private maxY = new Float64Array(0);
  private maxZ = new Float64Array(0);
  private childStart = new Uint32Array(0);
  private childEnd = new Uint32Array(0);
  private isLeafNode = new Uint8Array(0);
  private itemIndices = new Uint32Array(0);
  private rootIndex = -1;

  constructor(dimensions: 2 | 3 = 2, nodeCapacity = 16) {
    this.dimensions = dimensions;
    this.nodeCapacity = Math.max(2, nodeCapacity);
  }

  get size(): number {
    return this.itemCount;
  }

  build(boxes: readonly SpatialBox[]): this {
    const n = boxes.length;
    this.itemCount = n;
    if (n === 0) {
      this.nodeCount = 0;
      this.rootIndex = -1;
      return this;
    }

    // Sort-Tile-Recursive (STR) leaf ordering
    const sorted = [...boxes];
    const cap = this.nodeCapacity;
    const leafCount = Math.ceil(n / cap);
    const sliceCount = Math.max(1, Math.ceil(Math.sqrt(leafCount)));
    const xSliceSize = Math.ceil(n / sliceCount);

    sorted.sort((a, b) => a.minX + a.maxX - (b.minX + b.maxX));
    for (let sx = 0; sx < n; sx += xSliceSize) {
      const ex = Math.min(n, sx + xSliceSize);
      const ySlice = sorted.slice(sx, ex).sort((a, b) => a.minY + a.maxY - (b.minY + b.maxY));
      if (this.dimensions === 3) {
        const zSliceSize = Math.max(cap, Math.ceil((ex - sx) / Math.max(1, Math.cbrt(leafCount))));
        for (let sy = 0; sy < ySlice.length; sy += zSliceSize) {
          const ey = Math.min(ySlice.length, sy + zSliceSize);
          const zSub = ySlice
            .slice(sy, ey)
            .sort((a, b) => (a.minZ ?? 0) + (a.maxZ ?? 0) - ((b.minZ ?? 0) + (b.maxZ ?? 0)));
          for (let k = 0; k < zSub.length; k++) sorted[sx + sy + k] = zSub[k]!;
        }
      } else {
        for (let k = 0; k < ySlice.length; k++) sorted[sx + k] = ySlice[k]!;
      }
    }

    this.itemIndices = new Uint32Array(n);
    for (let i = 0; i < n; i++) this.itemIndices[i] = sorted[i]!.index;

    // Build levels bottom-up in temporary lists then pack into flat SoA TypedArrays
    interface TempNode {
      minX: number;
      minY: number;
      minZ: number;
      maxX: number;
      maxY: number;
      maxZ: number;
      start: number;
      end: number;
      isLeaf: boolean;
    }

    const allNodes: TempNode[] = [];
    const leafRanges: Array<{
      nodeIdx: number;
      minX: number;
      minY: number;
      minZ: number;
      maxX: number;
      maxY: number;
      maxZ: number;
    }> = [];

    for (let i = 0; i < n; i += cap) {
      const end = Math.min(n, i + cap);
      let x0 = Infinity;
      let y0 = Infinity;
      let z0 = Infinity;
      let x1 = -Infinity;
      let y1 = -Infinity;
      let z1 = -Infinity;
      for (let k = i; k < end; k++) {
        const b = sorted[k]!;
        x0 = Math.min(x0, b.minX);
        y0 = Math.min(y0, b.minY);
        z0 = Math.min(z0, b.minZ ?? 0);
        x1 = Math.max(x1, b.maxX);
        y1 = Math.max(y1, b.maxY);
        z1 = Math.max(z1, b.maxZ ?? 0);
      }
      const nodeIdx = allNodes.length;
      allNodes.push({ minX: x0, minY: y0, minZ: z0, maxX: x1, maxY: y1, maxZ: z1, start: i, end, isLeaf: true });
      leafRanges.push({ nodeIdx, minX: x0, minY: y0, minZ: z0, maxX: x1, maxY: y1, maxZ: z1 });
    }

    let levelStart = 0;
    let levelCount = leafRanges.length;
    while (levelCount > 1) {
      const nextStart = allNodes.length;
      for (let i = 0; i < levelCount; i += cap) {
        const startChild = levelStart + i;
        const endChild = levelStart + Math.min(levelCount, i + cap);
        let x0 = Infinity;
        let y0 = Infinity;
        let z0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        let z1 = -Infinity;
        for (let c = startChild; c < endChild; c++) {
          const ch = allNodes[c]!;
          x0 = Math.min(x0, ch.minX);
          y0 = Math.min(y0, ch.minY);
          z0 = Math.min(z0, ch.minZ);
          x1 = Math.max(x1, ch.maxX);
          y1 = Math.max(y1, ch.maxY);
          z1 = Math.max(z1, ch.maxZ);
        }
        allNodes.push({
          minX: x0,
          minY: y0,
          minZ: z0,
          maxX: x1,
          maxY: y1,
          maxZ: z1,
          start: startChild,
          end: endChild,
          isLeaf: false,
        });
      }
      levelStart = nextStart;
      levelCount = allNodes.length - nextStart;
    }

    // Store leaf item bounds too? Leaf nodes point to [start..end) in sorted item bounds!
    // Append leaf-item AABBs right after item indices in separate arrays for exact leaf filtering
    this.leafItemMinX = new Float64Array(n);
    this.leafItemMinY = new Float64Array(n);
    this.leafItemMinZ = new Float64Array(n);
    this.leafItemMaxX = new Float64Array(n);
    this.leafItemMaxY = new Float64Array(n);
    this.leafItemMaxZ = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      const b = sorted[i]!;
      this.leafItemMinX[i] = b.minX;
      this.leafItemMinY[i] = b.minY;
      this.leafItemMinZ[i] = b.minZ ?? 0;
      this.leafItemMaxX[i] = b.maxX;
      this.leafItemMaxY[i] = b.maxY;
      this.leafItemMaxZ[i] = b.maxZ ?? 0;
    }

    this.nodeCount = allNodes.length;
    this.rootIndex = this.nodeCount - 1;
    this.minX = new Float64Array(this.nodeCount);
    this.minY = new Float64Array(this.nodeCount);
    this.minZ = new Float64Array(this.nodeCount);
    this.maxX = new Float64Array(this.nodeCount);
    this.maxY = new Float64Array(this.nodeCount);
    this.maxZ = new Float64Array(this.nodeCount);
    this.childStart = new Uint32Array(this.nodeCount);
    this.childEnd = new Uint32Array(this.nodeCount);
    this.isLeafNode = new Uint8Array(this.nodeCount);

    for (let i = 0; i < this.nodeCount; i++) {
      const nd = allNodes[i]!;
      this.minX[i] = nd.minX;
      this.minY[i] = nd.minY;
      this.minZ[i] = nd.minZ;
      this.maxX[i] = nd.maxX;
      this.maxY[i] = nd.maxY;
      this.maxZ[i] = nd.maxZ;
      this.childStart[i] = nd.start;
      this.childEnd[i] = nd.end;
      this.isLeafNode[i] = nd.isLeaf ? 1 : 0;
    }

    return this;
  }

  private leafItemMinX = new Float64Array(0);
  private leafItemMinY = new Float64Array(0);
  private leafItemMinZ = new Float64Array(0);
  private leafItemMaxX = new Float64Array(0);
  private leafItemMaxY = new Float64Array(0);
  private leafItemMaxZ = new Float64Array(0);

  queryBox(minX: number, minY: number, maxX: number, maxY: number, minZ = -Infinity, maxZ = Infinity): number[] {
    if (this.rootIndex < 0) return [];
    const results: number[] = [];
    const stack: number[] = [this.rootIndex];
    const is3D = this.dimensions === 3;

    while (stack.length > 0) {
      const nodeIdx = stack.pop()!;
      if (
        this.maxX[nodeIdx]! < minX ||
        this.minX[nodeIdx]! > maxX ||
        this.maxY[nodeIdx]! < minY ||
        this.minY[nodeIdx]! > maxY ||
        (is3D && (this.maxZ[nodeIdx]! < minZ || this.minZ[nodeIdx]! > maxZ))
      ) {
        continue;
      }

      const start = this.childStart[nodeIdx]!;
      const end = this.childEnd[nodeIdx]!;
      if (this.isLeafNode[nodeIdx] === 1) {
        for (let i = start; i < end; i++) {
          if (
            this.leafItemMaxX[i]! >= minX &&
            this.leafItemMinX[i]! <= maxX &&
            this.leafItemMaxY[i]! >= minY &&
            this.leafItemMinY[i]! <= maxY &&
            (!is3D || (this.leafItemMaxZ[i]! >= minZ && this.leafItemMinZ[i]! <= maxZ))
          ) {
            results.push(this.itemIndices[i]!);
          }
        }
      } else {
        for (let c = start; c < end; c++) stack.push(c);
      }
    }

    return results;
  }

  queryPoint(x: number, y: number, z = 0): number[] {
    return this.queryBox(x, y, x, y, z, z);
  }

  private boxDistSq(
    x: number,
    y: number,
    z: number,
    x0: number,
    y0: number,
    z0: number,
    x1: number,
    y1: number,
    z1: number,
  ): number {
    const dx = x < x0 ? x0 - x : x > x1 ? x - x1 : 0;
    const dy = y < y0 ? y0 - y : y > y1 ? y - y1 : 0;
    const dz = this.dimensions === 3 ? (z < z0 ? z0 - z : z > z1 ? z - z1 : 0) : 0;
    return dx * dx + dy * dy + dz * dz;
  }

  queryKnn(x: number, y: number, k: number, z = 0): Array<{ index: number; distSq: number }> {
    if (this.rootIndex < 0 || k <= 0) return [];
    // Compact min-heap entries: { id, isItem, distSq }
    const heap: Array<{ id: number; isItem: boolean; distSq: number }> = [
      { id: this.rootIndex, isItem: false, distSq: 0 },
    ];
    const push = (entry: { id: number; isItem: boolean; distSq: number }) => {
      heap.push(entry);
      let idx = heap.length - 1;
      while (idx > 0) {
        const parent = (idx - 1) >>> 1;
        if (heap[parent]!.distSq <= heap[idx]!.distSq) break;
        const tmp = heap[parent]!;
        heap[parent] = heap[idx]!;
        heap[idx] = tmp;
        idx = parent;
      }
    };
    const pop = () => {
      const top = heap[0]!;
      const last = heap.pop()!;
      if (heap.length > 0) {
        heap[0] = last;
        let idx = 0;
        while (true) {
          const left = idx * 2 + 1;
          const right = left + 1;
          let smallest = idx;
          if (left < heap.length && heap[left]!.distSq < heap[smallest]!.distSq) smallest = left;
          if (right < heap.length && heap[right]!.distSq < heap[smallest]!.distSq) smallest = right;
          if (smallest === idx) break;
          const tmp = heap[idx]!;
          heap[idx] = heap[smallest]!;
          heap[smallest] = tmp;
          idx = smallest;
        }
      }
      return top;
    };

    const results: Array<{ index: number; distSq: number }> = [];
    while (heap.length > 0 && results.length < k) {
      const cur = pop();
      if (cur.isItem) {
        results.push({ index: this.itemIndices[cur.id]!, distSq: cur.distSq });
        continue;
      }
      const start = this.childStart[cur.id]!;
      const end = this.childEnd[cur.id]!;
      if (this.isLeafNode[cur.id] === 1) {
        for (let i = start; i < end; i++) {
          const d = this.boxDistSq(
            x,
            y,
            z,
            this.leafItemMinX[i]!,
            this.leafItemMinY[i]!,
            this.leafItemMinZ[i]!,
            this.leafItemMaxX[i]!,
            this.leafItemMaxY[i]!,
            this.leafItemMaxZ[i]!,
          );
          push({ id: i, isItem: true, distSq: d });
        }
      } else {
        for (let c = start; c < end; c++) {
          const d = this.boxDistSq(
            x,
            y,
            z,
            this.minX[c]!,
            this.minY[c]!,
            this.minZ[c]!,
            this.maxX[c]!,
            this.maxY[c]!,
            this.maxZ[c]!,
          );
          push({ id: c, isItem: false, distSq: d });
        }
      }
    }
    return results;
  }

  queryRay(origin: [number, number, number], dir: [number, number, number]): number[] {
    if (this.rootIndex < 0) return [];
    const invX = Math.abs(dir[0]) > 1e-12 ? 1 / dir[0] : 1e12;
    const invY = Math.abs(dir[1]) > 1e-12 ? 1 / dir[1] : 1e12;
    const invZ = Math.abs(dir[2]) > 1e-12 ? 1 / dir[2] : 1e12;

    const hitsBox = (x0: number, y0: number, z0: number, x1: number, y1: number, z1: number): boolean => {
      const tx1 = (x0 - origin[0]) * invX;
      const tx2 = (x1 - origin[0]) * invX;
      let tmin = Math.min(tx1, tx2);
      let tmax = Math.max(tx1, tx2);

      const ty1 = (y0 - origin[1]) * invY;
      const ty2 = (y1 - origin[1]) * invY;
      tmin = Math.max(tmin, Math.min(ty1, ty2));
      tmax = Math.min(tmax, Math.max(ty1, ty2));

      if (this.dimensions === 3) {
        const tz1 = (z0 - origin[2]) * invZ;
        const tz2 = (z1 - origin[2]) * invZ;
        tmin = Math.max(tmin, Math.min(tz1, tz2));
        tmax = Math.min(tmax, Math.max(tz1, tz2));
      }
      return tmax >= Math.max(0, tmin);
    };

    const results: number[] = [];
    const stack = [this.rootIndex];
    while (stack.length > 0) {
      const nodeIdx = stack.pop()!;
      if (
        !hitsBox(
          this.minX[nodeIdx]!,
          this.minY[nodeIdx]!,
          this.minZ[nodeIdx]!,
          this.maxX[nodeIdx]!,
          this.maxY[nodeIdx]!,
          this.maxZ[nodeIdx]!,
        )
      ) {
        continue;
      }
      const start = this.childStart[nodeIdx]!;
      const end = this.childEnd[nodeIdx]!;
      if (this.isLeafNode[nodeIdx] === 1) {
        for (let i = start; i < end; i++) {
          if (
            hitsBox(
              this.leafItemMinX[i]!,
              this.leafItemMinY[i]!,
              this.leafItemMinZ[i]!,
              this.leafItemMaxX[i]!,
              this.leafItemMaxY[i]!,
              this.leafItemMaxZ[i]!,
            )
          ) {
            results.push(this.itemIndices[i]!);
          }
        }
      } else {
        for (let c = start; c < end; c++) stack.push(c);
      }
    }
    return results;
  }
}
