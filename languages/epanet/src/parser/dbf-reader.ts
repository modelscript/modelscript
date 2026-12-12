// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Pure-TypeScript dBASE III/IV (.dbf) Binary Parser
 *
 * Uses `@modelscript/dsl` `defineBinaryCodec` for header/field-descriptor layout
 * to ingest InfoWater Pro `.IWDB/*.dbf` and Shapefile `.dbf` attribute tables.
 */

import { codec, defineBinaryCodec, staticByteSize } from "@modelscript/dsl";

export const DBF_HEADER_CODEC = defineBinaryCodec({
  name: "dbase_header",
  endian: "le",
  root: codec.struct({
    version: codec.u8(),
    year: codec.u8(),
    month: codec.u8(),
    day: codec.u8(),
    numRecords: codec.u32("le"),
    headerBytes: codec.u16("le"),
    recordBytes: codec.u16("le"),
    reserved: codec.bytes(20),
  }),
});

export const DBF_FIELD_DESC_CODEC = defineBinaryCodec({
  name: "dbase_field_descriptor",
  endian: "le",
  root: codec.struct({
    name: codec.fixedStr(11, "\0", true),
    fieldType: codec.fixedStr(1, "\0", false),
    reserved1: codec.u32("le"),
    length: codec.u8(),
    decimalCount: codec.u8(),
    reserved2: codec.bytes(14),
  }),
});

interface DbfFieldInfo {
  name: string;
  type: string;
  length: number;
}

function readAscii(bytes: Uint8Array, start: number, len: number): string {
  let out = "";
  const end = Math.min(bytes.length, start + len);
  for (let i = start; i < end; i++) {
    const ch = bytes[i]!;
    if (ch === 0) break;
    out += String.fromCharCode(ch);
  }
  return out.trim();
}

export function parseDbfBuffer(bytes: Uint8Array): Array<Record<string, unknown>> {
  const hdrSize = staticByteSize(DBF_HEADER_CODEC.root) ?? 32;
  const fldSize = staticByteSize(DBF_FIELD_DESC_CODEC.root) ?? 32;
  if (bytes.length < hdrSize) return [];

  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const numRecords = dv.getUint32(4, true);
  const headerBytes = dv.getUint16(8, true);
  const recordBytes = dv.getUint16(10, true);

  const fields: DbfFieldInfo[] = [];
  let off = hdrSize;
  while (off + fldSize <= headerBytes && bytes[off] !== 0x0d) {
    const name = readAscii(bytes, off, 11);
    const type = String.fromCharCode(bytes[off + 11] ?? 67);
    const length = bytes[off + 16] ?? 0;
    if (name && length > 0) {
      fields.push({ name, type, length });
    }
    off += fldSize;
  }

  const rows: Array<Record<string, unknown>> = [];
  let recOff = headerBytes;
  for (let r = 0; r < numRecords && recOff + recordBytes <= bytes.length; r++) {
    const deletedFlag = bytes[recOff];
    if (deletedFlag === 0x2a) {
      recOff += recordBytes;
      continue;
    }
    let fOff = recOff + 1;
    const row: Record<string, unknown> = {};
    for (const f of fields) {
      const raw = readAscii(bytes, fOff, f.length);
      if (f.type === "N" || f.type === "F") {
        const num = Number(raw);
        row[f.name] = raw === "" || Number.isNaN(num) ? 0 : num;
      } else if (f.type === "L") {
        row[f.name] = raw.toUpperCase() === "T" || raw.toUpperCase() === "Y";
      } else {
        row[f.name] = raw;
      }
      fOff += f.length;
    }
    rows.push(row);
    recOff += recordBytes;
  }

  return rows;
}
