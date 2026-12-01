// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Zero-dependency CRC-32 and stored (uncompressed) ZIP archive builder.
 */

const CRC32_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[n] = c;
}

/**
 * Computes standard IEEE 802.3 CRC-32 over a byte buffer.
 */
export function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (let i = 0; i < data.length; i++) {
    crc = CRC32_TABLE[(crc ^ data[i]!) & 0xff]! ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Builds an uncompressed (STORE, method 0) ZIP archive from named byte entries.
 */
export function buildStoredZip(entries: { name: string; data: Uint8Array }[]): Uint8Array {
  const encoder = new TextEncoder();
  const encodedEntries = entries.map((entry) => ({
    nameBytes: encoder.encode(entry.name),
    data: entry.data,
    crc: crc32(entry.data),
  }));

  let totalLocalSize = 0;
  let totalCdSize = 0;
  for (const entry of encodedEntries) {
    totalLocalSize += 30 + entry.nameBytes.length + entry.data.length;
    totalCdSize += 46 + entry.nameBytes.length;
  }

  const out = new Uint8Array(totalLocalSize + totalCdSize + 22);
  const view = new DataView(out.buffer);

  let localOffset = 0;
  let cdOffset = totalLocalSize;
  const localOffsets: number[] = [];

  for (const entry of encodedEntries) {
    localOffsets.push(localOffset);

    view.setUint32(localOffset, 0x04034b50, true); // Local file header signature
    view.setUint16(localOffset + 4, 20, true); // Version needed (2.0)
    view.setUint16(localOffset + 6, 0, true); // General purpose bit flag
    view.setUint16(localOffset + 8, 0, true); // Compression method (0 = stored)
    view.setUint16(localOffset + 10, 0, true); // Last mod file time
    view.setUint16(localOffset + 12, 0, true); // Last mod file date
    view.setUint32(localOffset + 14, entry.crc, true); // CRC-32
    view.setUint32(localOffset + 18, entry.data.length, true); // Compressed size
    view.setUint32(localOffset + 22, entry.data.length, true); // Uncompressed size
    view.setUint16(localOffset + 26, entry.nameBytes.length, true); // File name length
    view.setUint16(localOffset + 28, 0, true); // Extra field length

    out.set(entry.nameBytes, localOffset + 30);
    out.set(entry.data, localOffset + 30 + entry.nameBytes.length);

    localOffset += 30 + entry.nameBytes.length + entry.data.length;
  }

  for (let i = 0; i < encodedEntries.length; i++) {
    const entry = encodedEntries[i]!;
    const entryLocalOffset = localOffsets[i]!;

    view.setUint32(cdOffset, 0x02014b50, true); // Central directory header signature
    view.setUint16(cdOffset + 4, 20, true); // Version made by
    view.setUint16(cdOffset + 6, 20, true); // Version needed
    view.setUint16(cdOffset + 8, 0, true); // Bit flag
    view.setUint16(cdOffset + 10, 0, true); // Compression method (0 = stored)
    view.setUint16(cdOffset + 12, 0, true); // Mod time
    view.setUint16(cdOffset + 14, 0, true); // Mod date
    view.setUint32(cdOffset + 16, entry.crc, true); // CRC-32
    view.setUint32(cdOffset + 20, entry.data.length, true); // Compressed size
    view.setUint32(cdOffset + 24, entry.data.length, true); // Uncompressed size
    view.setUint16(cdOffset + 28, entry.nameBytes.length, true); // File name length
    view.setUint16(cdOffset + 30, 0, true); // Extra field length
    view.setUint16(cdOffset + 32, 0, true); // Comment length
    view.setUint16(cdOffset + 34, 0, true); // Disk number
    view.setUint16(cdOffset + 36, 0, true); // Internal attributes
    view.setUint32(cdOffset + 38, 0, true); // External attributes
    view.setUint32(cdOffset + 42, entryLocalOffset, true); // Local header offset

    out.set(entry.nameBytes, cdOffset + 46);
    cdOffset += 46 + entry.nameBytes.length;
  }

  // End of Central Directory Record (EOCD)
  view.setUint32(cdOffset, 0x06054b50, true);
  view.setUint16(cdOffset + 4, 0, true);
  view.setUint16(cdOffset + 6, 0, true);
  view.setUint16(cdOffset + 8, encodedEntries.length, true);
  view.setUint16(cdOffset + 10, encodedEntries.length, true);
  view.setUint32(cdOffset + 12, totalCdSize, true);
  view.setUint32(cdOffset + 16, totalLocalSize, true);
  view.setUint16(cdOffset + 20, 0, true);

  return out;
}
