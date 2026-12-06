// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * SEMI P39 OASIS (Open Artwork System Interchange Standard) Binary Encoder & Decoder.
 * Supports magic header `%SEMI-OASIS\r\n`, unsigned/signed LEB128 integers,
 * START (1), END (2), CELLNAME (3), CELL (13), PLACEMENT (17), TEXT (19),
 * RECTANGLE (20), POLYGON (21), and PATH (22) records.
 */

export interface OasisPlacement {
  cellName: string;
  x: number;
  y: number;
  magnification?: number;
  angleDeg?: number;
  flipX?: boolean;
}

export interface OasisRectangle {
  layer: number;
  datatype: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OasisPolygon {
  layer: number;
  datatype: number;
  x: number;
  y: number;
  /** Relative polygon vertices `(dx, dy)` in database units starting from `(x, y)`. */
  points: Array<[number, number]>;
}

export interface OasisPath {
  layer: number;
  datatype: number;
  halfWidth: number;
  x: number;
  y: number;
  points: Array<[number, number]>;
}

export interface OasisText {
  layer: number;
  texttype: number;
  x: number;
  y: number;
  text: string;
}

export interface OasisCell {
  name: string;
  placements: OasisPlacement[];
  rectangles: OasisRectangle[];
  polygons: OasisPolygon[];
  paths: OasisPath[];
  texts: OasisText[];
}

export interface OasisLibrary {
  version: string;
  unit: number; // DBU per micron (e.g. 1000 = 1 nm)
  cells: OasisCell[];
}

const OASIS_MAGIC = "%SEMI-OASIS\r\n";

const REC_START = 1;
const REC_END = 2;
const REC_CELLNAME_IMPLICIT = 3;
const REC_CELL_REFNUM = 13;
const REC_CELL_NAME = 14;
const REC_PLACEMENT = 17;
const REC_TEXT = 19;
const REC_RECTANGLE = 20;
const REC_POLYGON = 21;
const REC_PATH = 22;

class ByteWriter {
  private buf: number[] = [];

  pushByte(b: number) {
    this.buf.push(b & 0xff);
  }

  pushBytes(bytes: Uint8Array) {
    for (let i = 0; i < bytes.length; i++) this.buf.push(bytes[i]!);
  }

  writeUInt(val: number) {
    let n = Math.max(0, Math.trunc(val));
    do {
      let byte = n & 0x7f;
      n = Math.floor(n / 128);
      if (n > 0) byte |= 0x80;
      this.buf.push(byte);
    } while (n > 0);
  }

  writeSInt(val: number) {
    const v = Math.trunc(val);
    const encoded = v < 0 ? -v * 2 + 1 : v * 2;
    this.writeUInt(encoded);
  }

  writeReal(val: number) {
    // OASIS real type 7 (IEEE 754 binary64)
    this.pushByte(7);
    const dv = new DataView(new ArrayBuffer(8));
    dv.setFloat64(0, val, true);
    for (let i = 0; i < 8; i++) this.pushByte(dv.getUint8(i));
  }

  writeString(str: string) {
    const bytes = new TextEncoder().encode(str);
    this.writeUInt(bytes.length);
    this.pushBytes(bytes);
  }

  toUint8Array(): Uint8Array {
    return Uint8Array.from(this.buf);
  }
}

class ByteReader {
  pos = 0;
  constructor(private readonly data: Uint8Array) {}

  eof(): boolean {
    return this.pos >= this.data.length;
  }

  readByte(): number {
    if (this.pos >= this.data.length) throw new Error("Unexpected EOF in OASIS stream");
    return this.data[this.pos++]!;
  }

  readUInt(): number {
    let result = 0;
    let factor = 1;
    while (true) {
      const b = this.readByte();
      result += (b & 0x7f) * factor;
      if ((b & 0x80) === 0) break;
      factor *= 128;
    }
    return result;
  }

  readSInt(): number {
    const u = this.readUInt();
    return (u & 1) !== 0 ? -Math.floor(u / 2) : Math.floor(u / 2);
  }

  readReal(): number {
    const kind = this.readByte();
    if (kind === 7) {
      const slice = this.data.subarray(this.pos, this.pos + 8);
      this.pos += 8;
      const dv = new DataView(slice.buffer, slice.byteOffset, 8);
      return dv.getFloat64(0, true);
    }
    if (kind === 0) return this.readUInt();
    if (kind === 1) return -this.readUInt();
    throw new Error(`Unsupported OASIS real encoding kind ${kind}`);
  }

  readString(): string {
    const len = this.readUInt();
    const slice = this.data.subarray(this.pos, this.pos + len);
    this.pos += len;
    return new TextDecoder().decode(slice);
  }
}

export function encodeOasis(lib: OasisLibrary): Uint8Array {
  const w = new ByteWriter();
  w.pushBytes(new TextEncoder().encode(OASIS_MAGIC));

  // START record: version string, unit real, offset-flag=0
  w.pushByte(REC_START);
  w.writeString(lib.version || "1.0");
  w.writeReal(lib.unit || 1000);
  w.pushByte(0);

  // CELLNAME table (implicit refnums 0..N-1)
  const cellIndex = new Map<string, number>();
  lib.cells.forEach((c, idx) => {
    cellIndex.set(c.name, idx);
    w.pushByte(REC_CELLNAME_IMPLICIT);
    w.writeString(c.name);
  });

  for (let i = 0; i < lib.cells.length; i++) {
    const cell = lib.cells[i]!;
    w.pushByte(REC_CELL_REFNUM);
    w.writeUInt(i);

    for (const r of cell.rectangles) {
      w.pushByte(REC_RECTANGLE);
      // info byte: bit0=S(square=0), bit1=H(1), bit2=W(1), bit3=Y(1), bit4=X(1), bit5=R(0), bit6=D(1), bit7=L(1)
      w.pushByte(0b1101_1110);
      w.writeUInt(r.layer);
      w.writeUInt(r.datatype);
      w.writeUInt(r.width);
      w.writeUInt(r.height);
      w.writeSInt(r.x);
      w.writeSInt(r.y);
    }

    for (const p of cell.polygons) {
      w.pushByte(REC_POLYGON);
      w.pushByte(0b1111_0000);
      w.writeUInt(p.layer);
      w.writeUInt(p.datatype);
      // point-list type 4 (arbitrary delta pairs)
      w.pushByte(4);
      w.writeUInt(p.points.length);
      for (const [dx, dy] of p.points) {
        w.writeSInt(dx);
        w.writeSInt(dy);
      }
      w.writeSInt(p.x);
      w.writeSInt(p.y);
    }

    for (const p of cell.paths) {
      w.pushByte(REC_PATH);
      w.pushByte(0b1111_1000);
      w.writeUInt(p.layer);
      w.writeUInt(p.datatype);
      w.writeUInt(p.halfWidth);
      w.pushByte(4);
      w.writeUInt(p.points.length);
      for (const [dx, dy] of p.points) {
        w.writeSInt(dx);
        w.writeSInt(dy);
      }
      w.writeSInt(p.x);
      w.writeSInt(p.y);
    }

    for (const t of cell.texts) {
      w.pushByte(REC_TEXT);
      w.pushByte(0b1111_1000);
      w.writeString(t.text);
      w.writeUInt(t.layer);
      w.writeUInt(t.texttype);
      w.writeSInt(t.x);
      w.writeSInt(t.y);
    }

    for (const pl of cell.placements) {
      w.pushByte(REC_PLACEMENT);
      const hasMag = pl.magnification !== undefined && pl.magnification !== 1;
      const hasAng = pl.angleDeg !== undefined && pl.angleDeg !== 0;
      const info =
        0b1000_0000 | // C=1 (cell refnum)
        0b0011_0000 | // X=1, Y=1
        (hasMag ? 0b0000_0100 : 0) |
        (hasAng ? 0b0000_0010 : 0) |
        (pl.flipX ? 0b0000_0001 : 0);
      w.pushByte(info);
      w.writeUInt(cellIndex.get(pl.cellName) ?? 0);
      if (hasMag) w.writeReal(pl.magnification!);
      if (hasAng) w.writeReal(pl.angleDeg!);
      w.writeSInt(pl.x);
      w.writeSInt(pl.y);
    }
  }

  // END record: padding-string + validation-scheme(0)
  w.pushByte(REC_END);
  w.writeString("");
  w.pushByte(0);
  return w.toUint8Array();
}

export function decodeOasis(bytes: Uint8Array): OasisLibrary {
  const magicBytes = new TextDecoder().decode(bytes.subarray(0, OASIS_MAGIC.length));
  if (magicBytes !== OASIS_MAGIC) {
    throw new Error("Invalid OASIS file: missing %SEMI-OASIS magic header.");
  }

  const r = new ByteReader(bytes);
  r.pos = OASIS_MAGIC.length;

  let version = "1.0";
  let unit = 1000;
  const cellNames: string[] = [];
  const cells: OasisCell[] = [];
  let currentCell: OasisCell | null = null;

  while (!r.eof()) {
    const rec = r.readByte();
    if (rec === REC_START) {
      version = r.readString();
      unit = r.readReal();
      r.readByte(); // offset flag
    } else if (rec === REC_END) {
      r.readString();
      r.readByte();
      break;
    } else if (rec === REC_CELLNAME_IMPLICIT) {
      cellNames.push(r.readString());
    } else if (rec === REC_CELL_REFNUM || rec === REC_CELL_NAME) {
      const name = rec === REC_CELL_REFNUM ? (cellNames[r.readUInt()] ?? `CELL_${cells.length}`) : r.readString();
      currentCell = { name, placements: [], rectangles: [], polygons: [], paths: [], texts: [] };
      cells.push(currentCell);
    } else if (rec === REC_RECTANGLE && currentCell) {
      const info = r.readByte();
      const layer = (info & 0x80) !== 0 ? r.readUInt() : 0;
      const datatype = (info & 0x40) !== 0 ? r.readUInt() : 0;
      const width = (info & 0x04) !== 0 ? r.readUInt() : 0;
      const height = (info & 0x02) !== 0 ? r.readUInt() : width;
      const x = (info & 0x10) !== 0 ? r.readSInt() : 0;
      const y = (info & 0x08) !== 0 ? r.readSInt() : 0;
      currentCell.rectangles.push({ layer, datatype, x, y, width, height });
    } else if (rec === REC_POLYGON && currentCell) {
      const info = r.readByte();
      const layer = (info & 0x80) !== 0 ? r.readUInt() : 0;
      const datatype = (info & 0x40) !== 0 ? r.readUInt() : 0;
      r.readByte(); // point-list type
      const count = r.readUInt();
      const points: Array<[number, number]> = [];
      for (let i = 0; i < count; i++) points.push([r.readSInt(), r.readSInt()]);
      const x = (info & 0x20) !== 0 ? r.readSInt() : 0;
      const y = (info & 0x10) !== 0 ? r.readSInt() : 0;
      currentCell.polygons.push({ layer, datatype, x, y, points });
    } else if (rec === REC_PATH && currentCell) {
      const info = r.readByte();
      const layer = (info & 0x80) !== 0 ? r.readUInt() : 0;
      const datatype = (info & 0x40) !== 0 ? r.readUInt() : 0;
      const halfWidth = (info & 0x08) !== 0 ? r.readUInt() : 0;
      r.readByte();
      const count = r.readUInt();
      const points: Array<[number, number]> = [];
      for (let i = 0; i < count; i++) points.push([r.readSInt(), r.readSInt()]);
      const x = (info & 0x20) !== 0 ? r.readSInt() : 0;
      const y = (info & 0x10) !== 0 ? r.readSInt() : 0;
      currentCell.paths.push({ layer, datatype, halfWidth, x, y, points });
    } else if (rec === REC_TEXT && currentCell) {
      const info = r.readByte();
      const text = r.readString();
      const layer = (info & 0x40) !== 0 ? r.readUInt() : 0;
      const texttype = (info & 0x20) !== 0 ? r.readUInt() : 0;
      const x = (info & 0x10) !== 0 ? r.readSInt() : 0;
      const y = (info & 0x08) !== 0 ? r.readSInt() : 0;
      currentCell.texts.push({ layer, texttype, x, y, text });
    } else if (rec === REC_PLACEMENT && currentCell) {
      const info = r.readByte();
      const cellName = (info & 0x80) !== 0 ? (cellNames[r.readUInt()] ?? "") : "";
      const mag = (info & 0x04) !== 0 ? r.readReal() : undefined;
      const ang = (info & 0x02) !== 0 ? r.readReal() : undefined;
      const flipX = (info & 0x01) !== 0;
      const x = (info & 0x20) !== 0 ? r.readSInt() : 0;
      const y = (info & 0x10) !== 0 ? r.readSInt() : 0;
      currentCell.placements.push({
        cellName,
        x,
        y,
        ...(mag !== undefined ? { magnification: mag } : {}),
        ...(ang !== undefined ? { angleDeg: ang } : {}),
        ...(flipX ? { flipX: true } : {}),
      });
    } else {
      throw new Error(`Unsupported or unexpected OASIS record id ${rec} at byte ${r.pos - 1}`);
    }
  }

  return { version, unit, cells };
}
