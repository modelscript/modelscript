// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * OMG KerML Project Archive (.kpar) Importer & Exporter.
 *
 * Implements standard OMG SysML v2 / KerML `.kpar` archive packaging:
 *   - `.project.json`: Project name, description, version, and library usage dependencies.
 *   - `.meta.json`: Package-to-file `index`, `metamodel` URI, `created` timestamp, and SHA-256 `checksum` map.
 *   - `.sysml` / `.kerml`: Model source files (ZIP deflate / store).
 */

import { createHash } from "node:crypto";
import { deflateRawSync, inflateRawSync } from "node:zlib";

export const OMG_SYSML2_METAMODEL_URI = "https://www.omg.org/spec/SysML/20250201";
export const OMG_KERML_METAMODEL_URI = "https://www.omg.org/spec/KerML/20250201";

export interface KparUsageEntry {
  resource: string;
  versionConstraint?: string | undefined;
}

export interface KparProjectMetadata {
  name: string;
  description?: string | undefined;
  version?: string | undefined;
  usage?: KparUsageEntry[] | undefined;
}

export interface KparChecksumEntry {
  value: string;
  algorithm: string;
}

export interface KparMetaManifest {
  index: Record<string, string>;
  created?: string | undefined;
  metamodel?: string | undefined;
  checksum?: Record<string, KparChecksumEntry> | undefined;
}

export interface KparExportOptions {
  project: KparProjectMetadata;
  files: Record<string, string>;
  index?: Record<string, string> | undefined;
  metamodel?: string | undefined;
  created?: string | undefined;
  includeChecksums?: boolean | undefined;
}

export interface KparImportOptions {
  verifyChecksums?: boolean | undefined;
}

export interface KparArchiveData {
  project: KparProjectMetadata | null;
  meta: KparMetaManifest | null;
  files: Record<string, string>;
  checksumValid: boolean;
  checksumErrors: string[];
}

// ---------------------------------------------------------------------------
// Minimal Dependency-Free ZIP Reader / Writer (Store + Deflate)
// ---------------------------------------------------------------------------

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries: Array<{ name: string; data: Uint8Array }>): Uint8Array {
  const localChunks: Buffer[] = [];
  const centralChunks: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf-8");
    const rawBuf = Buffer.from(entry.data);
    const compressed = deflateRawSync(rawBuf);
    const useDeflate = compressed.length < rawBuf.length;
    const payload = useDeflate ? compressed : rawBuf;
    const method = useDeflate ? 8 : 0;
    const crc = crc32(rawBuf);

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4); // version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 flag
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(0, 10); // mod time
    localHeader.writeUInt16LE(0x0021, 12); // mod date (1980-01-01)
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // extra len

    localChunks.push(localHeader, nameBuf, payload);

    // Central directory header (46 bytes + filename)
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4); // version made by
    centralHeader.writeUInt16LE(20, 6); // version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0x0021, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30); // extra len
    centralHeader.writeUInt16LE(0, 32); // comment len
    centralHeader.writeUInt16LE(0, 34); // disk number
    centralHeader.writeUInt16LE(0, 36); // internal attrs
    centralHeader.writeUInt32LE(0, 38); // external attrs
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDir = Buffer.concat(centralChunks);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralDir.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, centralDir, eocd]);
}

function readZip(zipBytes: Uint8Array): Map<string, Uint8Array> {
  const buf = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes);
  const files = new Map<string, Uint8Array>();

  let eocdOffset = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid .kpar archive: missing ZIP end-of-central-directory");
  }

  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  let pos = cdOffset;
  const cdEnd = cdOffset + cdSize;

  while (pos + 46 <= cdEnd && buf.readUInt32LE(pos) === 0x02014b50) {
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const fileNameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOffset = buf.readUInt32LE(pos + 42);

    const fileName = buf.subarray(pos + 46, pos + 46 + fileNameLen).toString("utf-8");
    pos += 46 + fileNameLen + extraLen + commentLen;

    if (fileName.endsWith("/")) continue;
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid .kpar archive: corrupt local header for '${fileName}'`);
    }

    const localNameLen = buf.readUInt16LE(localOffset + 26);
    const localExtraLen = buf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const compressed = buf.subarray(dataStart, dataStart + compressedSize);

    if (method === 0) {
      files.set(fileName, compressed);
    } else if (method === 8) {
      files.set(fileName, inflateRawSync(compressed));
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for '${fileName}'`);
    }
  }

  return files;
}

function sha256Hex(content: string | Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function extractTopLevelPackageNames(source: string): string[] {
  const names: string[] = [];
  const regex = /^\s*(?:standard\s+)?(?:library\s+)?package\s+('[^']+'|[A-Za-z_][A-Za-z0-9_]*)\s*\{/gm;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(source)) !== null) {
    const raw = match[1]!;
    names.push(raw.startsWith("'") && raw.endsWith("'") ? raw.slice(1, -1) : raw);
  }
  return names;
}

// ---------------------------------------------------------------------------
// Public .kpar API
// ---------------------------------------------------------------------------

export class KparArchive {
  /**
   * Exports SysML v2 / KerML model files and metadata into an OMG `.kpar` archive.
   */
  public static exportToKpar(options: KparExportOptions): Uint8Array {
    const includeChecksums = options.includeChecksums ?? true;
    const index: Record<string, string> = { ...(options.index ?? {}) };
    const checksum: Record<string, KparChecksumEntry> = {};

    const entries: Array<{ name: string; data: Uint8Array }> = [];

    for (const [filePath, content] of Object.entries(options.files)) {
      const normalizedPath = filePath.replace(/^\/+/, "");
      const bytes = Buffer.from(content, "utf-8");
      entries.push({ name: normalizedPath, data: bytes });

      if (includeChecksums) {
        checksum[normalizedPath] = {
          value: sha256Hex(bytes),
          algorithm: "SHA256",
        };
      }

      if (!options.index && (normalizedPath.endsWith(".sysml") || normalizedPath.endsWith(".kerml"))) {
        for (const pkgName of extractTopLevelPackageNames(content)) {
          if (!(pkgName in index)) {
            index[pkgName] = normalizedPath;
          }
        }
      }
    }

    const meta: KparMetaManifest = {
      index,
      created: options.created ?? new Date().toISOString(),
      metamodel: options.metamodel ?? OMG_SYSML2_METAMODEL_URI,
      ...(includeChecksums ? { checksum } : {}),
    };

    entries.unshift(
      { name: ".project.json", data: Buffer.from(JSON.stringify(options.project, null, 2), "utf-8") },
      { name: ".meta.json", data: Buffer.from(JSON.stringify(meta, null, 2), "utf-8") },
    );

    return buildZip(entries);
  }

  /**
   * Imports an OMG `.kpar` archive, parsing `.project.json`, `.meta.json`, and model files,
   * and optionally verifying SHA-256 checksums.
   */
  public static importFromKpar(archiveBytes: Uint8Array, options: KparImportOptions = {}): KparArchiveData {
    const verifyChecksums = options.verifyChecksums ?? true;
    const rawFiles = readZip(archiveBytes);

    let project: KparProjectMetadata | null = null;
    let meta: KparMetaManifest | null = null;
    const files: Record<string, string> = {};
    const checksumErrors: string[] = [];

    const projectBytes = rawFiles.get(".project.json");
    if (projectBytes) {
      project = JSON.parse(Buffer.from(projectBytes).toString("utf-8")) as KparProjectMetadata;
    }

    const metaBytes = rawFiles.get(".meta.json");
    if (metaBytes) {
      meta = JSON.parse(Buffer.from(metaBytes).toString("utf-8")) as KparMetaManifest;
    }

    for (const [name, bytes] of rawFiles.entries()) {
      if (name === ".project.json" || name === ".meta.json") continue;
      files[name] = Buffer.from(bytes).toString("utf-8");

      if (verifyChecksums && meta?.checksum?.[name]) {
        const expected = meta.checksum[name]!;
        if (expected.algorithm.toUpperCase() === "SHA256") {
          const actual = sha256Hex(bytes);
          if (actual !== expected.value) {
            checksumErrors.push(`Checksum mismatch for '${name}': expected ${expected.value}, got ${actual}`);
          }
        }
      }
    }

    return {
      project,
      meta,
      files,
      checksumValid: checksumErrors.length === 0,
      checksumErrors,
    };
  }
}
