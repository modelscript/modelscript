// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-dependency Microsoft Compound File Binary (OLE/CFB) parser & builder.
 *
 * Supports MS-CFB v3 (512-byte sectors) and v4 (4096-byte sectors), DIFAT/FAT
 * chains, MiniFAT/MiniStream (< 4096-byte cutoff), and hierarchical red-black
 * sibling directory trees.
 */

const CFB_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1] as const;

const DIFSECT = 0xfffffffc;
const FATSECT = 0xfffffffd;
const ENDOFCHAIN = 0xfffffffe;
const FREESECT = 0xffffffff;
const NOSTREAM = 0xffffffff;

const OBJ_UNKNOWN = 0;
const OBJ_STORAGE = 1;
const OBJ_STREAM = 2;
const OBJ_ROOT = 5;

const COLOR_RED = 0;
const COLOR_BLACK = 1;

const HEADER_SIZE = 512;
const DIR_ENTRY_SIZE = 128;
const HEADER_DIFAT_COUNT = 109;
const MINI_SECTOR_SIZE = 64;
const MINI_STREAM_CUTOFF = 4096;

export interface OleCfbEntry {
  id: number;
  name: string;
  path: string;
  type: "root" | "storage" | "stream";
  size: number;
  startingSector: number;
  leftSiblingId: number;
  rightSiblingId: number;
  childId: number;
  data?: Uint8Array;
}

export interface OleCfbArchive {
  majorVersion: number;
  minorVersion: number;
  sectorSize: number;
  miniSectorSize: number;
  miniStreamCutoffSize: number;
  entries: OleCfbEntry[];
  streams: Map<string, Uint8Array>;
}

function readU16(view: DataView, offset: number): number {
  return view.getUint16(offset, true);
}

function readU32(view: DataView, offset: number): number {
  return view.getUint32(offset, true);
}

function writeU16(view: DataView, offset: number, val: number): void {
  view.setUint16(offset, val & 0xffff, true);
}

function writeU32(view: DataView, offset: number, val: number): void {
  view.setUint32(offset, val >>> 0, true);
}

function isSpecialSector(sec: number): boolean {
  return sec >= DIFSECT;
}

function decodeUtf16LeName(bytes: Uint8Array, byteOffset: number, byteLen: number): string {
  const clamped = Math.min(Math.max(0, byteLen), 64);
  if (clamped < 2) return "";
  let end = clamped;
  // Strip trailing UTF-16LE null terminator(s)
  while (end >= 2 && bytes[byteOffset + end - 2] === 0 && bytes[byteOffset + end - 1] === 0) {
    end -= 2;
  }
  let out = "";
  for (let i = 0; i + 1 < end; i += 2) {
    const code = bytes[byteOffset + i]! | (bytes[byteOffset + i + 1]! << 8);
    if (code === 0) break;
    out += String.fromCharCode(code);
  }
  return out;
}

function encodeUtf16LeName(name: string, target: Uint8Array, offset: number): number {
  const maxChars = 31; // 31 chars + null terminator = 64 bytes
  const truncated = name.length > maxChars ? name.slice(0, maxChars) : name;
  for (let i = 0; i < truncated.length; i++) {
    const code = truncated.charCodeAt(i);
    target[offset + i * 2] = code & 0xff;
    target[offset + i * 2 + 1] = (code >>> 8) & 0xff;
  }
  target[offset + truncated.length * 2] = 0;
  target[offset + truncated.length * 2 + 1] = 0;
  return (truncated.length + 1) * 2;
}

function normalizeStreamPath(streamPath: string): string {
  return streamPath.replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
}

/** MS-CFB directory entry name comparison: shorter length first, then uppercase UTF-16 code units. */
function compareCfbNames(a: string, b: string): number {
  if (a.length !== b.length) return a.length - b.length;
  const ua = a.toUpperCase();
  const ub = b.toUpperCase();
  for (let i = 0; i < ua.length; i++) {
    const ca = ua.charCodeAt(i);
    const cb = ub.charCodeAt(i);
    if (ca !== cb) return ca - cb;
  }
  return 0;
}

function readSectorChain(fat: Uint32Array, startSector: number, maxSectors: number, label: string): number[] {
  if (startSector === ENDOFCHAIN || startSector === FREESECT) return [];
  const chain: number[] = [];
  const visited = new Set<number>();
  let curr = startSector;

  while (curr !== ENDOFCHAIN) {
    if (curr === FREESECT || isSpecialSector(curr)) {
      throw new Error(`Invalid sector ID 0x${curr.toString(16)} in ${label} chain.`);
    }
    if (curr >= fat.length || curr >= maxSectors) {
      throw new Error(`Out-of-bounds sector ${curr} (max ${maxSectors}) in ${label} chain.`);
    }
    if (visited.has(curr)) {
      throw new Error(`Cyclic sector chain detected at sector ${curr} in ${label}.`);
    }
    visited.add(curr);
    chain.push(curr);
    curr = fat[curr]!;
  }

  return chain;
}

function readBytesFromSectorChain(
  bytes: Uint8Array,
  sectorSize: number,
  chain: number[],
  totalSize?: number,
): Uint8Array {
  const capacity = chain.length * sectorSize;
  const outLen = totalSize !== undefined ? Math.min(totalSize, capacity) : capacity;
  const out = new Uint8Array(outLen);
  let offset = 0;

  for (const sec of chain) {
    if (offset >= outLen) break;
    const srcStart = (sec + 1) * sectorSize;
    if (srcStart + sectorSize > bytes.length) {
      throw new Error(`Truncated OLE/CFB file: sector ${sec} exceeds input length (${bytes.length}).`);
    }
    const copyLen = Math.min(sectorSize, outLen - offset);
    out.set(bytes.subarray(srcStart, srcStart + copyLen), offset);
    offset += copyLen;
  }

  return out;
}

function readBytesFromMiniChain(
  miniStream: Uint8Array,
  miniFat: Uint32Array,
  miniSectorSize: number,
  startMiniSector: number,
  streamSize: number,
  streamName: string,
): Uint8Array {
  if (streamSize === 0) return new Uint8Array(0);
  const chain: number[] = [];
  const visited = new Set<number>();
  const maxMiniSectors = Math.floor(miniStream.length / miniSectorSize);
  let curr = startMiniSector;

  while (curr !== ENDOFCHAIN) {
    if (curr === FREESECT || isSpecialSector(curr)) {
      throw new Error(`Invalid mini-sector ID 0x${curr.toString(16)} in stream '${streamName}'.`);
    }
    if (curr >= miniFat.length || curr >= maxMiniSectors) {
      throw new Error(`Out-of-bounds mini-sector ${curr} in stream '${streamName}'.`);
    }
    if (visited.has(curr)) {
      throw new Error(`Cyclic mini-sector chain detected at ${curr} in stream '${streamName}'.`);
    }
    visited.add(curr);
    chain.push(curr);
    curr = miniFat[curr]!;
  }

  if (chain.length * miniSectorSize < streamSize) {
    throw new Error(
      `Truncated mini-stream chain for '${streamName}': expected ${streamSize} bytes, got ${chain.length * miniSectorSize}.`,
    );
  }

  const out = new Uint8Array(streamSize);
  let offset = 0;
  for (const miniSec of chain) {
    if (offset >= streamSize) break;
    const srcStart = miniSec * miniSectorSize;
    const copyLen = Math.min(miniSectorSize, streamSize - offset);
    out.set(miniStream.subarray(srcStart, srcStart + copyLen), offset);
    offset += copyLen;
  }
  return out;
}

/**
 * Parse a Microsoft Compound File Binary (OLE/CFB) container into its directory
 * tree and named streams.
 */
export function parseOleCfb(bytes: Uint8Array): OleCfbArchive {
  if (bytes.length < HEADER_SIZE) {
    throw new Error(`Invalid OLE/CFB file: expected at least ${HEADER_SIZE} bytes, got ${bytes.length}.`);
  }

  for (let i = 0; i < CFB_MAGIC.length; i++) {
    if (bytes[i] !== CFB_MAGIC[i]) {
      throw new Error("Invalid OLE/CFB signature (expected D0 CF 11 E0 A1 B1 1A E1).");
    }
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const minorVersion = readU16(view, 0x18);
  const majorVersion = readU16(view, 0x1a);
  const byteOrder = readU16(view, 0x1c);
  if (byteOrder !== 0xfffe) {
    throw new Error(`Unsupported OLE/CFB byte order 0x${byteOrder.toString(16)} (expected 0xFFFE).`);
  }

  const sectorShift = readU16(view, 0x1e);
  if ((majorVersion === 3 && sectorShift !== 9) || (majorVersion === 4 && sectorShift !== 12)) {
    throw new Error(`Invalid OLE/CFB sector shift ${sectorShift} for major version ${majorVersion}.`);
  }
  if (majorVersion !== 3 && majorVersion !== 4) {
    throw new Error(`Unsupported OLE/CFB major version ${majorVersion} (only v3 and v4 supported).`);
  }

  const sectorSize = 1 << sectorShift;
  const miniSectorShift = readU16(view, 0x20);
  const miniSectorSize = 1 << miniSectorShift;
  if (miniSectorSize !== MINI_SECTOR_SIZE) {
    throw new Error(`Unsupported OLE/CFB mini-sector size ${miniSectorSize} (expected 64).`);
  }

  if (bytes.length < sectorSize) {
    throw new Error(`Truncated OLE/CFB file: expected at least ${sectorSize} header bytes.`);
  }

  const numFatSectors = readU32(view, 0x2c);
  const firstDirSector = readU32(view, 0x30);
  const miniStreamCutoffSize = readU32(view, 0x38) || MINI_STREAM_CUTOFF;
  const firstMiniFatSector = readU32(view, 0x3c);
  const numMiniFatSectors = readU32(view, 0x40);
  const firstDifatSector = readU32(view, 0x44);
  const numDifatSectors = readU32(view, 0x48);

  const totalFileSectors = Math.floor((bytes.length - sectorSize) / sectorSize);
  const u32PerSector = sectorSize >>> 2;

  // 1. Collect FAT sector indices from header DIFAT + DIFAT sector chain
  const fatSectorIds: number[] = [];
  for (let i = 0; i < HEADER_DIFAT_COUNT; i++) {
    const secId = readU32(view, 0x4c + i * 4);
    if (secId === FREESECT || secId === ENDOFCHAIN) break;
    fatSectorIds.push(secId);
  }

  if (firstDifatSector !== ENDOFCHAIN && firstDifatSector !== FREESECT && numDifatSectors > 0) {
    let currDifat = firstDifatSector;
    const visitedDifat = new Set<number>();
    let difatCount = 0;

    while (currDifat !== ENDOFCHAIN && currDifat !== FREESECT) {
      if (difatCount >= numDifatSectors) {
        throw new Error("DIFAT chain exceeds declared DIFAT sector count.");
      }
      if (currDifat >= totalFileSectors) {
        throw new Error(`Out-of-bounds DIFAT sector ${currDifat}.`);
      }
      if (visitedDifat.has(currDifat)) {
        throw new Error(`Cyclic DIFAT chain detected at sector ${currDifat}.`);
      }
      visitedDifat.add(currDifat);
      difatCount++;

      const secOffset = (currDifat + 1) * sectorSize;
      if (secOffset + sectorSize > bytes.length) {
        throw new Error(`Truncated DIFAT sector ${currDifat}.`);
      }
      for (let i = 0; i < u32PerSector - 1; i++) {
        const fatSec = readU32(view, secOffset + i * 4);
        if (fatSec === FREESECT || fatSec === ENDOFCHAIN) continue;
        fatSectorIds.push(fatSec);
      }
      currDifat = readU32(view, secOffset + (u32PerSector - 1) * 4);
    }
  }

  const effectiveFatIds = numFatSectors > 0 ? fatSectorIds.slice(0, numFatSectors) : fatSectorIds;
  if (effectiveFatIds.length === 0) {
    throw new Error("OLE/CFB archive contains no FAT sectors.");
  }

  // 2. Load FAT table
  const fat = new Uint32Array(effectiveFatIds.length * u32PerSector);
  for (let s = 0; s < effectiveFatIds.length; s++) {
    const fatSec = effectiveFatIds[s]!;
    if (fatSec >= totalFileSectors) {
      throw new Error(`Out-of-bounds FAT sector ${fatSec}.`);
    }
    const secOffset = (fatSec + 1) * sectorSize;
    if (secOffset + sectorSize > bytes.length) {
      throw new Error(`Truncated FAT sector ${fatSec}.`);
    }
    const base = s * u32PerSector;
    for (let i = 0; i < u32PerSector; i++) {
      fat[base + i] = readU32(view, secOffset + i * 4);
    }
  }

  // 3. Read Directory sectors
  const dirChain = readSectorChain(fat, firstDirSector, totalFileSectors, "Directory");
  if (dirChain.length === 0) {
    throw new Error("OLE/CFB archive contains an empty directory chain.");
  }
  const dirBytes = readBytesFromSectorChain(bytes, sectorSize, dirChain);
  const dirView = new DataView(dirBytes.buffer, dirBytes.byteOffset, dirBytes.byteLength);
  const numDirEntries = Math.floor(dirBytes.length / DIR_ENTRY_SIZE);

  interface RawDirEntry {
    id: number;
    name: string;
    objType: number;
    leftSiblingId: number;
    rightSiblingId: number;
    childId: number;
    startingSector: number;
    size: number;
  }

  const rawEntries: RawDirEntry[] = [];
  for (let id = 0; id < numDirEntries; id++) {
    const off = id * DIR_ENTRY_SIZE;
    const objType = dirBytes[off + 0x42]!;
    const nameByteLen = readU16(dirView, off + 0x40);
    const name = decodeUtf16LeName(dirBytes, off, nameByteLen);
    const leftSiblingId = readU32(dirView, off + 0x44);
    const rightSiblingId = readU32(dirView, off + 0x48);
    const childId = readU32(dirView, off + 0x4c);
    const startingSector = readU32(dirView, off + 0x74);
    const sizeLow = readU32(dirView, off + 0x78);
    const sizeHigh = readU32(dirView, off + 0x7c);
    // MS-CFB spec: for v3 files, upper 32 bits of stream size MUST be ignored
    const size = majorVersion === 3 ? sizeLow : sizeLow + sizeHigh * 0x100000000;

    rawEntries.push({
      id,
      name,
      objType,
      leftSiblingId,
      rightSiblingId,
      childId,
      startingSector,
      size,
    });
  }

  const rootRaw = rawEntries[0];
  if (!rootRaw || rootRaw.objType !== OBJ_ROOT) {
    throw new Error("OLE/CFB root directory entry missing or invalid.");
  }

  // 4. Read MiniFAT and MiniStream if present
  let miniFat: Uint32Array = new Uint32Array(0);
  if (firstMiniFatSector !== ENDOFCHAIN && firstMiniFatSector !== FREESECT && numMiniFatSectors > 0) {
    const miniFatChain = readSectorChain(fat, firstMiniFatSector, totalFileSectors, "MiniFAT");
    const miniFatBytes = readBytesFromSectorChain(bytes, sectorSize, miniFatChain);
    const mfView = new DataView(miniFatBytes.buffer, miniFatBytes.byteOffset, miniFatBytes.byteLength);
    miniFat = new Uint32Array(Math.floor(miniFatBytes.length / 4));
    for (let i = 0; i < miniFat.length; i++) {
      miniFat[i] = readU32(mfView, i * 4);
    }
  }

  let miniStream: Uint8Array = new Uint8Array(0);
  if (rootRaw.size > 0 && rootRaw.startingSector !== ENDOFCHAIN && rootRaw.startingSector !== FREESECT) {
    const miniStreamChain = readSectorChain(fat, rootRaw.startingSector, totalFileSectors, "MiniStream");
    if (miniStreamChain.length * sectorSize < rootRaw.size) {
      throw new Error("Truncated MiniStream in OLE/CFB archive.");
    }
    miniStream = readBytesFromSectorChain(bytes, sectorSize, miniStreamChain, rootRaw.size);
  }

  // 5. Reconstruct hierarchical tree by traversing red-black sibling trees
  const entries: OleCfbEntry[] = [
    {
      id: rootRaw.id,
      name: rootRaw.name,
      path: "",
      type: "root",
      size: rootRaw.size,
      startingSector: rootRaw.startingSector,
      leftSiblingId: rootRaw.leftSiblingId,
      rightSiblingId: rootRaw.rightSiblingId,
      childId: rootRaw.childId,
    },
  ];
  const streams = new Map<string, Uint8Array>();
  const visitedDirIds = new Set<number>([0]);

  const traverseSiblingTree = (startChildId: number, parentPath: string): void => {
    if (startChildId === NOSTREAM) return;
    const stack: number[] = [startChildId];
    const siblingOrder: RawDirEntry[] = [];

    // Collect in-order via explicit stack with cycle protection
    const localVisited = new Set<number>();
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (id === NOSTREAM) continue;
      if (id >= rawEntries.length) {
        throw new Error(`Out-of-bounds directory entry ID ${id}.`);
      }
      if (localVisited.has(id) || visitedDirIds.has(id)) {
        throw new Error(`Cyclic directory tree reference at entry ID ${id}.`);
      }
      localVisited.add(id);
      visitedDirIds.add(id);

      const node = rawEntries[id]!;
      if (node.objType === OBJ_UNKNOWN) continue;

      if (node.rightSiblingId !== NOSTREAM) stack.push(node.rightSiblingId);
      siblingOrder.push(node);
      if (node.leftSiblingId !== NOSTREAM) stack.push(node.leftSiblingId);
    }

    for (const node of siblingOrder) {
      const entryPath = parentPath ? `${parentPath}/${node.name}` : node.name;
      if (node.objType === OBJ_STORAGE) {
        entries.push({
          id: node.id,
          name: node.name,
          path: entryPath,
          type: "storage",
          size: 0,
          startingSector: node.startingSector,
          leftSiblingId: node.leftSiblingId,
          rightSiblingId: node.rightSiblingId,
          childId: node.childId,
        });
        traverseSiblingTree(node.childId, entryPath);
      } else if (node.objType === OBJ_STREAM) {
        let data: Uint8Array;
        if (node.size === 0) {
          data = new Uint8Array(0);
        } else if (node.size < miniStreamCutoffSize) {
          data = readBytesFromMiniChain(miniStream, miniFat, miniSectorSize, node.startingSector, node.size, entryPath);
        } else {
          const chain = readSectorChain(fat, node.startingSector, totalFileSectors, entryPath);
          if (chain.length * sectorSize < node.size) {
            throw new Error(
              `Truncated stream '${entryPath}': expected ${node.size} bytes, got ${chain.length * sectorSize}.`,
            );
          }
          data = readBytesFromSectorChain(bytes, sectorSize, chain, node.size);
        }
        entries.push({
          id: node.id,
          name: node.name,
          path: entryPath,
          type: "stream",
          size: node.size,
          startingSector: node.startingSector,
          leftSiblingId: node.leftSiblingId,
          rightSiblingId: node.rightSiblingId,
          childId: node.childId,
          data,
        });
        streams.set(entryPath, data);
      }
    }
  };

  traverseSiblingTree(rootRaw.childId, "");

  return {
    majorVersion,
    minorVersion,
    sectorSize,
    miniSectorSize,
    miniStreamCutoffSize,
    entries,
    streams,
  };
}

/**
 * Retrieve a stream payload by path (case-insensitive fallback per MS-CFB spec).
 */
export function getOleStream(archive: OleCfbArchive, streamPath: string): Uint8Array | undefined {
  const norm = normalizeStreamPath(streamPath);
  const direct = archive.streams.get(norm);
  if (direct !== undefined) return direct;

  const lower = norm.toLowerCase();
  for (const [k, v] of archive.streams.entries()) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/**
 * List all stream paths in the parsed OLE/CFB archive.
 */
export function listOleStreams(archive: OleCfbArchive): string[] {
  return [...archive.streams.keys()];
}

// ── OLE/CFB v3 Builder ──

interface BuildTreeNode {
  id: number;
  name: string;
  type: "root" | "storage" | "stream";
  data: Uint8Array;
  children: Map<string, BuildTreeNode>;
  leftSiblingId: number;
  rightSiblingId: number;
  childId: number;
  color: number;
  startingSector: number;
}

/**
 * Build a valid MS-CFB v3 container from a map of stream paths to byte payloads.
 * Supports nested paths (e.g. `"Board6/Data"`) and places `< 4096`-byte streams
 * in the MiniFAT/MiniStream and `>= 4096`-byte streams in regular FAT sectors.
 */
export function buildOleCfb(streams: Record<string, Uint8Array>): Uint8Array {
  const sectorSize = 512;
  const miniSectorSize = 64;
  const u32PerSector = sectorSize >>> 2;

  const root: BuildTreeNode = {
    id: 0,
    name: "Root Entry",
    type: "root",
    data: new Uint8Array(0),
    children: new Map(),
    leftSiblingId: NOSTREAM,
    rightSiblingId: NOSTREAM,
    childId: NOSTREAM,
    color: COLOR_BLACK,
    startingSector: ENDOFCHAIN,
  };

  const allNodes: BuildTreeNode[] = [root];

  const sortedPaths = Object.keys(streams)
    .map((p) => ({ raw: p, norm: normalizeStreamPath(p) }))
    .filter((p) => p.norm.length > 0)
    .sort((a, b) => a.norm.localeCompare(b.norm));

  for (const { raw, norm } of sortedPaths) {
    const parts = norm.split("/").filter((s) => s.length > 0);
    if (parts.length === 0) continue;
    let curr = root;
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i]!;
      const isLeaf = i === parts.length - 1;
      let existing = curr.children.get(seg);
      if (!existing) {
        existing = {
          id: allNodes.length,
          name: seg,
          type: isLeaf ? "stream" : "storage",
          data: isLeaf ? (streams[raw] ?? new Uint8Array(0)) : new Uint8Array(0),
          children: new Map(),
          leftSiblingId: NOSTREAM,
          rightSiblingId: NOSTREAM,
          childId: NOSTREAM,
          color: COLOR_BLACK,
          startingSector: ENDOFCHAIN,
        };
        curr.children.set(seg, existing);
        allNodes.push(existing);
      } else if (isLeaf) {
        existing.type = "stream";
        existing.data = streams[raw] ?? new Uint8Array(0);
      }
      curr = existing;
    }
  }

  // Link each parent's children as a balanced red-black tree
  const buildBalancedTree = (sorted: BuildTreeNode[], lo: number, hi: number, depth: number): number => {
    if (lo > hi) return NOSTREAM;
    const mid = (lo + hi) >>> 1;
    const node = sorted[mid]!;
    node.leftSiblingId = buildBalancedTree(sorted, lo, mid - 1, depth + 1);
    node.rightSiblingId = buildBalancedTree(sorted, mid + 1, hi, depth + 1);
    // Root of sibling tree black; leaf-level nodes can be red
    node.color = depth === 0 ? COLOR_BLACK : lo === hi ? COLOR_RED : COLOR_BLACK;
    return node.id;
  };

  for (const node of allNodes) {
    if (node.children.size === 0) continue;
    const sortedChildren = [...node.children.values()].sort((a, b) => compareCfbNames(a.name, b.name));
    node.childId = buildBalancedTree(sortedChildren, 0, sortedChildren.length - 1, 0);
  }

  // Partition stream payloads into MiniStream vs FAT sectors
  const miniStreamChunks: Uint8Array[] = [];
  const miniFatEntries: number[] = [];
  const largeStreams: BuildTreeNode[] = [];

  for (const node of allNodes) {
    if (node.type !== "stream" || node.data.length === 0) continue;
    if (node.data.length < MINI_STREAM_CUTOFF) {
      const miniCount = Math.ceil(node.data.length / miniSectorSize);
      const startMini = miniFatEntries.length;
      node.startingSector = startMini;
      for (let m = 0; m < miniCount; m++) {
        const chunk = new Uint8Array(miniSectorSize);
        const sliceStart = m * miniSectorSize;
        const sliceEnd = Math.min(sliceStart + miniSectorSize, node.data.length);
        chunk.set(node.data.subarray(sliceStart, sliceEnd), 0);
        miniStreamChunks.push(chunk);
        miniFatEntries.push(m + 1 < miniCount ? startMini + m + 1 : ENDOFCHAIN);
      }
    } else {
      largeStreams.push(node);
    }
  }

  const miniStreamTotalBytes = miniStreamChunks.length * miniSectorSize;
  const miniStreamSectors = miniStreamTotalBytes > 0 ? Math.ceil(miniStreamTotalBytes / sectorSize) : 0;
  const miniFatSectors = miniFatEntries.length > 0 ? Math.ceil((miniFatEntries.length * 4) / sectorSize) : 0;
  const largeStreamSectors = largeStreams.reduce((acc, n) => acc + Math.ceil(n.data.length / sectorSize), 0);
  const dirSectors = Math.ceil((allNodes.length * DIR_ENTRY_SIZE) / sectorSize);

  const nonFatSectors = miniStreamSectors + miniFatSectors + largeStreamSectors + dirSectors;

  // Fixed-point solve for FAT + DIFAT sector counts
  let numFatSectors = Math.max(1, Math.ceil(nonFatSectors / u32PerSector));
  let numDifatSectors = 0;
  for (let iter = 0; iter < 6; iter++) {
    numDifatSectors =
      numFatSectors > HEADER_DIFAT_COUNT ? Math.ceil((numFatSectors - HEADER_DIFAT_COUNT) / (u32PerSector - 1)) : 0;
    const totalNeeded = nonFatSectors + numFatSectors + numDifatSectors;
    const nextFat = Math.max(1, Math.ceil(totalNeeded / u32PerSector));
    if (nextFat === numFatSectors) break;
    numFatSectors = nextFat;
  }

  const totalSectors = nonFatSectors + numFatSectors + numDifatSectors;
  const out = new Uint8Array((totalSectors + 1) * sectorSize);
  const outView = new DataView(out.buffer, out.byteOffset, out.byteLength);

  // Build FAT entries table
  const fatEntries = new Uint32Array(numFatSectors * u32PerSector);
  fatEntries.fill(FREESECT);

  let nextSector = 0;

  // 1. Write MiniStream
  const firstMiniStreamSector = miniStreamSectors > 0 ? nextSector : ENDOFCHAIN;
  if (miniStreamSectors > 0) {
    const miniStreamStartByte = (nextSector + 1) * sectorSize;
    for (let i = 0; i < miniStreamChunks.length; i++) {
      out.set(miniStreamChunks[i]!, miniStreamStartByte + i * miniSectorSize);
    }
    for (let s = 0; s < miniStreamSectors; s++) {
      const sec = nextSector + s;
      fatEntries[sec] = s + 1 < miniStreamSectors ? sec + 1 : ENDOFCHAIN;
    }
    nextSector += miniStreamSectors;
  }
  root.startingSector = firstMiniStreamSector;
  root.data = new Uint8Array(miniStreamTotalBytes); // only length is used for root size

  // 2. Write MiniFAT
  const firstMiniFatSector = miniFatSectors > 0 ? nextSector : ENDOFCHAIN;
  if (miniFatSectors > 0) {
    const miniFatStartByte = (nextSector + 1) * sectorSize;
    for (let i = 0; i < miniFatEntries.length; i++) {
      writeU32(outView, miniFatStartByte + i * 4, miniFatEntries[i]!);
    }
    // Pad remainder of last MiniFAT sector with FREESECT
    const totalMiniFatSlots = miniFatSectors * u32PerSector;
    for (let i = miniFatEntries.length; i < totalMiniFatSlots; i++) {
      writeU32(outView, miniFatStartByte + i * 4, FREESECT);
    }
    for (let s = 0; s < miniFatSectors; s++) {
      const sec = nextSector + s;
      fatEntries[sec] = s + 1 < miniFatSectors ? sec + 1 : ENDOFCHAIN;
    }
    nextSector += miniFatSectors;
  }

  // 3. Write Large Streams
  for (const node of largeStreams) {
    const secCount = Math.ceil(node.data.length / sectorSize);
    node.startingSector = nextSector;
    const dstByte = (nextSector + 1) * sectorSize;
    out.set(node.data, dstByte);
    for (let s = 0; s < secCount; s++) {
      const sec = nextSector + s;
      fatEntries[sec] = s + 1 < secCount ? sec + 1 : ENDOFCHAIN;
    }
    nextSector += secCount;
  }

  // 4. Write Directory Sectors
  const firstDirSector = nextSector;
  const dirStartByte = (firstDirSector + 1) * sectorSize;
  for (let i = 0; i < allNodes.length; i++) {
    const node = allNodes[i]!;
    const entryOff = dirStartByte + i * DIR_ENTRY_SIZE;
    const nameByteLen = encodeUtf16LeName(node.name, out, entryOff);
    writeU16(outView, entryOff + 0x40, nameByteLen);
    out[entryOff + 0x42] = node.type === "root" ? OBJ_ROOT : node.type === "storage" ? OBJ_STORAGE : OBJ_STREAM;
    out[entryOff + 0x43] = node.color;
    writeU32(outView, entryOff + 0x44, node.leftSiblingId);
    writeU32(outView, entryOff + 0x48, node.rightSiblingId);
    writeU32(outView, entryOff + 0x4c, node.childId);
    writeU32(outView, entryOff + 0x74, node.startingSector);
    const size = node.type === "root" ? miniStreamTotalBytes : node.type === "stream" ? node.data.length : 0;
    writeU32(outView, entryOff + 0x78, size);
    writeU32(outView, entryOff + 0x7c, 0);
  }
  // Remaining unused directory entries in last directory sector have objType = 0 (already zeroed)
  for (let s = 0; s < dirSectors; s++) {
    const sec = nextSector + s;
    fatEntries[sec] = s + 1 < dirSectors ? sec + 1 : ENDOFCHAIN;
  }
  nextSector += dirSectors;

  // 5. Reserve FAT and DIFAT sector IDs and mark them in FAT
  const fatSectorList: number[] = [];
  for (let s = 0; s < numFatSectors; s++) {
    const sec = nextSector++;
    fatSectorList.push(sec);
    fatEntries[sec] = FATSECT;
  }

  const difatSectorList: number[] = [];
  for (let s = 0; s < numDifatSectors; s++) {
    const sec = nextSector++;
    difatSectorList.push(sec);
    fatEntries[sec] = DIFSECT;
  }

  // Write FAT sectors to output
  for (let s = 0; s < fatSectorList.length; s++) {
    const fatSecOff = (fatSectorList[s]! + 1) * sectorSize;
    const base = s * u32PerSector;
    for (let i = 0; i < u32PerSector; i++) {
      writeU32(outView, fatSecOff + i * 4, fatEntries[base + i]!);
    }
  }

  // Write DIFAT sectors if numFatSectors > 109
  for (let d = 0; d < difatSectorList.length; d++) {
    const difatSecOff = (difatSectorList[d]! + 1) * sectorSize;
    const fatBase = HEADER_DIFAT_COUNT + d * (u32PerSector - 1);
    for (let i = 0; i < u32PerSector - 1; i++) {
      const fatId = fatBase + i < fatSectorList.length ? fatSectorList[fatBase + i]! : FREESECT;
      writeU32(outView, difatSecOff + i * 4, fatId);
    }
    const nextDifat = d + 1 < difatSectorList.length ? difatSectorList[d + 1]! : ENDOFCHAIN;
    writeU32(outView, difatSecOff + (u32PerSector - 1) * 4, nextDifat);
  }

  // 6. Write 512-byte Header
  for (let i = 0; i < CFB_MAGIC.length; i++) {
    out[i] = CFB_MAGIC[i]!;
  }
  writeU16(outView, 0x18, 0x003e); // MinorVersion
  writeU16(outView, 0x1a, 3); // MajorVersion v3
  writeU16(outView, 0x1c, 0xfffe); // Little-endian
  writeU16(outView, 0x1e, 9); // SectorShift (512)
  writeU16(outView, 0x20, 6); // MiniSectorShift (64)
  writeU32(outView, 0x28, 0); // NumDirSectors (0 for v3)
  writeU32(outView, 0x2c, numFatSectors);
  writeU32(outView, 0x30, firstDirSector);
  writeU32(outView, 0x34, 0); // TransactionSignature
  writeU32(outView, 0x38, MINI_STREAM_CUTOFF);
  writeU32(outView, 0x3c, firstMiniFatSector);
  writeU32(outView, 0x40, miniFatSectors);
  writeU32(outView, 0x44, difatSectorList.length > 0 ? difatSectorList[0]! : ENDOFCHAIN);
  writeU32(outView, 0x48, numDifatSectors);

  for (let i = 0; i < HEADER_DIFAT_COUNT; i++) {
    const fatId = i < fatSectorList.length ? fatSectorList[i]! : FREESECT;
    writeU32(outView, 0x4c + i * 4, fatId);
  }

  return out;
}
