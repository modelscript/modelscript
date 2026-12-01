// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Uncompressed ZIP archive builder (with optional payload alignment).
 */

import { buildStoredZip } from "@modelscript/runtime";
import { computeCrc32 } from "./crc32.js";

export interface StoredZipOptions {
  /** Byte alignment boundary for each file payload (e.g. `64` for AOUSD USDZ). */
  alignment?: number | undefined;
}

/**
 * Creates an uncompressed (STORE) ZIP archive, optionally aligning each file payload
 * to a byte boundary via the Local File Header extra field.
 */
export function createStoredZipArchive(
  files: Record<string, string | Uint8Array>,
  options?: StoredZipOptions,
): Uint8Array {
  const alignment = Math.max(1, options?.alignment ?? 1);
  const encoder = new TextEncoder();
  if (alignment <= 1) {
    return buildStoredZip(
      Object.entries(files).map(([name, content]) => ({
        name,
        data: typeof content === "string" ? encoder.encode(content) : content,
      })),
    );
  }
  const entries: {
    fileName: string;
    nameBytes: Uint8Array;
    dataBytes: Uint8Array;
    crc32: number;
    padLength: number;
    localHeaderOffset: number;
  }[] = [];

  let currentOffset = 0;

  // First pass: compute offsets, payload padding, and CRC32
  for (const [fileName, content] of Object.entries(files)) {
    const dataBytes = typeof content === "string" ? encoder.encode(content) : content;
    const nameBytes = encoder.encode(fileName);
    const crc = computeCrc32(dataBytes);

    // Fixed LFH header = 30 bytes.
    const unpaddedDataOffset = currentOffset + 30 + nameBytes.length;
    const remainder = unpaddedDataOffset % alignment;
    const padLength = remainder === 0 ? 0 : alignment - remainder;
    const localHeaderOffset = currentOffset;

    entries.push({
      fileName,
      nameBytes,
      dataBytes,
      crc32: crc,
      padLength,
      localHeaderOffset,
    });

    currentOffset += 30 + nameBytes.length + padLength + dataBytes.length;
  }

  const cdOffset = currentOffset;
  let cdSize = 0;
  for (const entry of entries) {
    cdSize += 46 + entry.nameBytes.length;
  }

  const eocdSize = 22;
  const totalArchiveSize = cdOffset + cdSize + eocdSize;
  const buffer = new Uint8Array(totalArchiveSize);
  const view = new DataView(buffer.buffer);

  let writePos = 0;

  // 1. Write Local File Headers and padded payloads
  for (const entry of entries) {
    view.setUint32(writePos, 0x04034b50, true);
    view.setUint16(writePos + 4, 20, true); // Version needed (2.0)
    view.setUint16(writePos + 6, 0, true); // General purpose flags
    view.setUint16(writePos + 8, 0, true); // Compression = STORE (0)
    view.setUint16(writePos + 10, 0, true); // DOS time
    view.setUint16(writePos + 12, 0x5421, true); // DOS date (2022-01-01)
    view.setUint32(writePos + 14, entry.crc32, true);
    view.setUint32(writePos + 18, entry.dataBytes.length, true); // Compressed size
    view.setUint32(writePos + 22, entry.dataBytes.length, true); // Uncompressed size
    view.setUint16(writePos + 26, entry.nameBytes.length, true);
    view.setUint16(writePos + 28, entry.padLength, true); // Extra field holds alignment padding

    writePos += 30;
    buffer.set(entry.nameBytes, writePos);
    writePos += entry.nameBytes.length;

    if (entry.padLength > 0) {
      buffer.fill(0, writePos, writePos + entry.padLength);
      writePos += entry.padLength;
    }

    if (alignment > 1 && writePos % alignment !== 0) {
      throw new Error(
        `Internal ZIP alignment error: data for '${entry.fileName}' starts at unaligned offset ${writePos}`,
      );
    }

    buffer.set(entry.dataBytes, writePos);
    writePos += entry.dataBytes.length;
  }

  // 2. Write Central Directory
  for (const entry of entries) {
    view.setUint32(writePos, 0x02014b50, true);
    view.setUint16(writePos + 4, 20, true); // Version made by
    view.setUint16(writePos + 6, 20, true); // Version needed
    view.setUint16(writePos + 8, 0, true); // Flags
    view.setUint16(writePos + 10, 0, true); // Compression = STORE
    view.setUint16(writePos + 12, 0, true); // DOS time
    view.setUint16(writePos + 14, 0x5421, true); // DOS date
    view.setUint32(writePos + 16, entry.crc32, true);
    view.setUint32(writePos + 20, entry.dataBytes.length, true);
    view.setUint32(writePos + 24, entry.dataBytes.length, true);
    view.setUint16(writePos + 28, entry.nameBytes.length, true);
    view.setUint16(writePos + 30, 0, true); // Extra field length
    view.setUint16(writePos + 32, 0, true); // Comment length
    view.setUint16(writePos + 34, 0, true); // Disk start
    view.setUint16(writePos + 36, 0, true); // Internal attributes
    view.setUint32(writePos + 38, 0, true); // External attributes
    view.setUint32(writePos + 42, entry.localHeaderOffset, true);

    writePos += 46;
    buffer.set(entry.nameBytes, writePos);
    writePos += entry.nameBytes.length;
  }

  // 3. Write End of Central Directory (EOCD)
  view.setUint32(writePos, 0x06054b50, true);
  view.setUint16(writePos + 4, 0, true); // Disk number
  view.setUint16(writePos + 6, 0, true); // CD start disk
  view.setUint16(writePos + 8, entries.length, true); // Total entries this disk
  view.setUint16(writePos + 10, entries.length, true); // Total entries
  view.setUint32(writePos + 12, cdSize, true); // CD size
  view.setUint32(writePos + 16, cdOffset, true); // CD offset
  view.setUint16(writePos + 20, 0, true); // Comment length

  return buffer;
}

/**
 * Creates an uncompressed, 64-byte aligned ZIP archive conforming to the
 * Alliance for OpenUSD (AOUSD) USDZ package specification.
 *
 * Each file payload starts at a 64-byte boundary relative to the beginning
 * of the zip archive, enabling direct memory-mapping (`mmap`) on Apple Vision Pro,
 * iOS AR Quick Look, and NVIDIA Omniverse runtimes.
 */
export function createUsdzArchive(files: Record<string, string | Uint8Array>): Uint8Array {
  return createStoredZipArchive(files, { alignment: 64 });
}
