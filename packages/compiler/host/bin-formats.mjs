// SPDX-License-Identifier: AGPL-3.0-or-later
// Binary firmware container converters: UF2 (Microsoft USB Flashing Format) & Intel HEX.

export const UF2_FAMILIES = {
  rp2040: 0xe48bff56,
  "rp2350-arm": 0xe48bff59,
  "rp2350-rv32": 0xe48bff5a,
  stm32f4: 0x57755a57,
  ra4m1: 0x4d415234,
  "uno-r4": 0x4d415234,
  esp32c3: 0xd42ba06c,
};

export function binToUf2(binBuf, baseAddr, familyId = 0) {
  const payloadSize = 256;
  const numBlocks = Math.max(1, Math.ceil(binBuf.length / payloadSize));
  const out = Buffer.alloc(numBlocks * 512, 0);
  for (let i = 0; i < numBlocks; i++) {
    const blk = i * 512;
    const chunkStart = i * payloadSize;
    const chunkLen = Math.min(payloadSize, Math.max(0, binBuf.length - chunkStart));
    out.writeUInt32LE(0x0a324655, blk + 0); // magicStart0 ("UF2\n")
    out.writeUInt32LE(0x9e5d5157, blk + 4); // magicStart1
    out.writeUInt32LE(familyId ? 0x00002000 : 0x00000000, blk + 8); // flags (familyID present)
    out.writeUInt32LE((baseAddr + chunkStart) >>> 0, blk + 12); // targetAddr
    out.writeUInt32LE(payloadSize, blk + 16); // payloadSize
    out.writeUInt32LE(i, blk + 20); // blockNo
    out.writeUInt32LE(numBlocks, blk + 24); // numBlocks
    out.writeUInt32LE(familyId >>> 0, blk + 28); // fileSize / familyID
    if (chunkLen > 0) {
      binBuf.copy(out, blk + 32, chunkStart, chunkStart + chunkLen);
    }
    out.writeUInt32LE(0x0ab16f30, blk + 508); // magicEnd
  }
  return out;
}

function ihexRecord(addr16, recType, dataBytes) {
  const len = dataBytes.length;
  let sum = len + ((addr16 >> 8) & 0xff) + (addr16 & 0xff) + recType;
  let hex =
    len.toString(16).padStart(2, "0") + addr16.toString(16).padStart(4, "0") + recType.toString(16).padStart(2, "0");
  for (const b of dataBytes) {
    sum += b;
    hex += b.toString(16).padStart(2, "0");
  }
  const cksum = (-sum & 0xff).toString(16).padStart(2, "0");
  return `:${hex}${cksum}`.toUpperCase();
}

export function binToIhex(binBuf, baseAddr) {
  const lines = [];
  let curUpper = -1;
  for (let off = 0; off < binBuf.length; off += 16) {
    const addr = (baseAddr + off) >>> 0;
    const upper = (addr >>> 16) & 0xffff;
    if (upper !== curUpper) {
      curUpper = upper;
      lines.push(ihexRecord(0, 4, [(upper >> 8) & 0xff, upper & 0xff]));
    }
    const chunk = [];
    const end = Math.min(binBuf.length, off + 16);
    for (let j = off; j < end; j++) chunk.push(binBuf[j]);
    lines.push(ihexRecord(addr & 0xffff, 0, chunk));
  }
  lines.push(":00000001FF");
  return lines.join("\n") + "\n";
}
