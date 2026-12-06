// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Bidirectional Binary-to-SoA Codec Emitter & Runtime Engine.
 *
 * Compiles a declarative `BinaryCodecDefinition` into:
 *  1. `emitAssemblyScriptCodec`: Deterministic linear-memory AssemblyScript/WASM codec
 *     with tightly packed SoA column buffers, `decode`, `encode`, resumable streaming
 *     (`streamInit` / `streamFeed` / `streamFlush`), and O(1) stride/offset exports.
 *  2. `emitTypeScriptCodecBindings`: Strongly typed zero-copy `TypedArray` SoA views
 *     over `wasmMemory.buffer` + streaming & random-access slice helpers.
 *  3. `createRuntimeBinaryCodec`: Direct JS/TS runtime codec supporting `decode`, `encode`,
 *     chunked `decodeStream`, and O(1) `readSlice` seeking.
 */

import * as pako from "pako";
import {
  staticByteSize,
  type BinaryBTreeIndexCodec,
  type BinaryChecksumAlgo,
  type BinaryCodecDefinition,
  type BinaryCodecNode,
  type BinaryExpr,
  type BinaryFieldDef,
  type BinaryPredicate,
  type BinaryRTreeIndexCodec,
  type BinaryScalarKind,
  type BinarySoaTableCodec,
  type Endianness,
} from "../../dsl/codec-types.js";
import {
  computeAdler32,
  computeCrc16Modbus,
  computeCrc32,
  computeSum32,
  computeUstarChecksum,
  LinearBTreeIndex,
  LinearRTreeIndex,
  readTypedArrayBulk,
  writeTypedArrayBulk,
  type SpatialBox,
  type TypedArrayResult,
} from "./binary-indexes.js";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8");

export interface RandomAccessReader {
  readonly byteLength: number;
  read(offset: number, length: number): Uint8Array | Promise<Uint8Array>;
}

export interface StreamDecodeResult<THeader = Record<string, unknown>> {
  header: THeader;
  framesEmitted: number;
}

export interface RuntimeBinaryCodec<T extends Record<string, unknown> = Record<string, unknown>> {
  readonly definition: BinaryCodecDefinition;
  decode(bytes: Uint8Array): T;
  encode(value: T): Uint8Array;
  decodeStream<TFrame = Record<string, unknown>>(
    chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
    onFrame: (frame: TFrame, index: number) => void | Promise<void>,
  ): Promise<StreamDecodeResult>;
  readSlice<TFrame = Record<string, unknown>>(
    reader: RandomAccessReader,
    startIndex: number,
    count: number,
  ): Promise<{ header: Record<string, unknown>; frames: TFrame[] }>;
}

// ---------------------------------------------------------------------------
// Scalar helpers
// ---------------------------------------------------------------------------

function scalarByteSize(kind: BinaryScalarKind): number {
  switch (kind) {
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

function asTypeForScalar(kind: BinaryScalarKind): string {
  return kind;
}

function typedArrayCtorForScalar(kind: BinaryScalarKind): string {
  switch (kind) {
    case "u8":
      return "Uint8Array";
    case "i8":
      return "Int8Array";
    case "u16":
      return "Uint16Array";
    case "i16":
      return "Int16Array";
    case "u32":
      return "Uint32Array";
    case "i32":
      return "Int32Array";
    case "u64":
      return "BigUint64Array";
    case "i64":
      return "BigInt64Array";
    case "f32":
      return "Float32Array";
    case "f64":
      return "Float64Array";
  }
}

function createTypedArrayForScalar(
  kind: BinaryScalarKind,
  length: number,
): ArrayLike<number | bigint> & Record<number, number | bigint> {
  switch (kind) {
    case "u8":
      return new Uint8Array(length);
    case "i8":
      return new Int8Array(length);
    case "u16":
      return new Uint16Array(length);
    case "i16":
      return new Int16Array(length);
    case "u32":
      return new Uint32Array(length);
    case "i32":
      return new Int32Array(length);
    case "u64":
      return new BigUint64Array(length) as unknown as ArrayLike<number | bigint> & Record<number, number | bigint>;
    case "i64":
      return new BigInt64Array(length) as unknown as ArrayLike<number | bigint> & Record<number, number | bigint>;
    case "f32":
      return new Float32Array(length);
    case "f64":
      return new Float64Array(length);
  }
}

function resolveScopePath(scope: Record<string, unknown>, path: string): unknown {
  if (!path.includes(".")) return scope[path];
  let cur: unknown = scope;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function evalExpr(expr: BinaryExpr, scope: Record<string, unknown>): unknown {
  if (typeof expr === "number") return expr;
  if (typeof expr === "string") return resolveScopePath(scope, expr);
  const l = Number(evalExpr(expr.left, scope) ?? 0);
  const r = Number(evalExpr(expr.right, scope) ?? 0);
  switch (expr.op) {
    case "+":
      return l + r;
    case "-":
      return l - r;
    case "*":
      return l * r;
    case "/":
      return r === 0 ? 0 : Math.trunc(l / r);
    case "%":
      return r === 0 ? 0 : l % r;
    case "&":
      return (l | 0) & (r | 0);
    case "|":
      return l | 0 | (r | 0);
    case "<<":
      return (l | 0) << (r | 0);
    case ">>":
      return (l | 0) >> (r | 0);
  }
}

function evalIntExpr(expr: BinaryExpr, scope: Record<string, unknown>): number {
  return Number(evalExpr(expr, scope) ?? 0);
}

function evalPredicate(pred: BinaryPredicate, scope: Record<string, unknown>): boolean {
  const actual = evalExpr(pred.field, scope);
  const expected = pred.value;
  if (typeof actual === "bigint" && typeof expected === "number" && Number.isInteger(expected)) {
    const expBig = BigInt(expected);
    switch (pred.op) {
      case "==":
        return actual === expBig;
      case "!=":
        return actual !== expBig;
      case "<":
        return actual < expBig;
      case "<=":
        return actual <= expBig;
      case ">":
        return actual > expBig;
      case ">=":
        return actual >= expBig;
    }
  }
  switch (pred.op) {
    case "==":
      return actual === expected;
    case "!=":
      return actual !== expected;
    case "<":
      return Number(actual) < Number(expected);
    case "<=":
      return Number(actual) <= Number(expected);
    case ">":
      return Number(actual) > Number(expected);
    case ">=":
      return Number(actual) >= Number(expected);
  }
}

// ---------------------------------------------------------------------------
// Runtime Reader / Writer
// ---------------------------------------------------------------------------

class ByteCursor {
  readonly view: DataView;
  offset = 0;

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.byteLength - this.offset;
  }

  readScalar(kind: BinaryScalarKind, endian: Endianness): number | bigint {
    const le = endian === "le";
    const o = this.offset;
    const size = scalarByteSize(kind);
    if (o + size > this.bytes.byteLength) {
      throw new RangeError(`Unexpected EOF reading ${kind} at offset ${o}`);
    }
    this.offset += size;
    switch (kind) {
      case "u8":
        return this.view.getUint8(o);
      case "i8":
        return this.view.getInt8(o);
      case "u16":
        return this.view.getUint16(o, le);
      case "i16":
        return this.view.getInt16(o, le);
      case "u32":
        return this.view.getUint32(o, le);
      case "i32":
        return this.view.getInt32(o, le);
      case "u64":
        return this.view.getBigUint64(o, le);
      case "i64":
        return this.view.getBigInt64(o, le);
      case "f32":
        return this.view.getFloat32(o, le);
      case "f64":
        return this.view.getFloat64(o, le);
    }
  }

  readBytes(len: number): Uint8Array {
    if (len < 0 || this.offset + len > this.bytes.byteLength) {
      throw new RangeError(`Unexpected EOF reading ${len} bytes at offset ${this.offset}`);
    }
    const slice = this.bytes.slice(this.offset, this.offset + len);
    this.offset += len;
    return slice;
  }

  skip(len: number): void {
    if (len < 0 || this.offset + len > this.bytes.byteLength) {
      throw new RangeError(`Unexpected EOF skipping ${len} bytes at offset ${this.offset}`);
    }
    this.offset += len;
  }
}

class ByteBuilder {
  private buf: Uint8Array;
  private view: DataView;
  length = 0;

  constructor(initialCapacity = 4096) {
    this.buf = new Uint8Array(initialCapacity);
    this.view = new DataView(this.buf.buffer);
  }

  private ensure(extra: number): void {
    if (this.length + extra <= this.buf.byteLength) return;
    let nextCap = this.buf.byteLength * 2;
    while (nextCap < this.length + extra) nextCap *= 2;
    const next = new Uint8Array(nextCap);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
    this.view = new DataView(this.buf.buffer);
  }

  writeScalar(kind: BinaryScalarKind, val: number | bigint, endian: Endianness): void {
    const size = scalarByteSize(kind);
    this.ensure(size);
    const le = endian === "le";
    const o = this.length;
    switch (kind) {
      case "u8":
        this.view.setUint8(o, Number(val));
        break;
      case "i8":
        this.view.setInt8(o, Number(val));
        break;
      case "u16":
        this.view.setUint16(o, Number(val), le);
        break;
      case "i16":
        this.view.setInt16(o, Number(val), le);
        break;
      case "u32":
        this.view.setUint32(o, Number(val), le);
        break;
      case "i32":
        this.view.setInt32(o, Number(val), le);
        break;
      case "u64":
        this.view.setBigUint64(o, typeof val === "bigint" ? val : BigInt(Math.trunc(val)), le);
        break;
      case "i64":
        this.view.setBigInt64(o, typeof val === "bigint" ? val : BigInt(Math.trunc(val)), le);
        break;
      case "f32":
        this.view.setFloat32(o, Number(val), le);
        break;
      case "f64":
        this.view.setFloat64(o, Number(val), le);
        break;
    }
    this.length += size;
  }

  writeBytes(bytes: Uint8Array): void {
    this.ensure(bytes.byteLength);
    this.buf.set(bytes, this.length);
    this.length += bytes.byteLength;
  }

  patchScalar(offset: number, kind: BinaryScalarKind, val: number | bigint, endian: Endianness): void {
    const saved = this.length;
    this.length = offset;
    this.writeScalar(kind, val, endian);
    this.length = saved;
  }

  patchBytes(offset: number, bytes: Uint8Array): void {
    this.buf.set(bytes, offset);
  }

  viewBytes(): Uint8Array {
    return this.buf.subarray(0, this.length);
  }

  finish(): Uint8Array {
    return this.buf.slice(0, this.length);
  }
}

interface EncodeState {
  fieldOffsets: Map<string, { offset: number; kind: BinaryScalarKind; endian: Endianness }>;
  deferredOffsets: Array<{
    backpatchField?: string | undefined;
    explicitOffset?: number | undefined;
    node: BinaryCodecNode;
    val: unknown;
    endian: Endianness;
    scope: Record<string, unknown>;
  }>;
  deferredChecksums: Array<{
    patchOffset: number;
    algo: BinaryChecksumAlgo;
    startExpr: BinaryExpr;
    endExpr?: BinaryExpr | undefined;
    target: BinaryScalarKind | "ascii-octal-8";
    endian: Endianness;
    scope: Record<string, unknown>;
  }>;
  modal: Record<string, unknown>;
}

function createEncodeState(): EncodeState {
  return { fieldOffsets: new Map(), deferredOffsets: [], deferredChecksums: [], modal: {} };
}

function computeChecksumByAlgo(algo: BinaryChecksumAlgo, bytes: Uint8Array, start: number, end: number): number {
  switch (algo) {
    case "crc16-modbus":
      return computeCrc16Modbus(bytes, start, end);
    case "crc32":
      return computeCrc32(bytes, start, end);
    case "adler32":
      return computeAdler32(bytes, start, end);
    case "ustar-sum":
      return computeUstarChecksum(bytes, start, end);
    case "sum32":
      return computeSum32(bytes, start, end);
  }
}

function readVarintValue(cur: ByteCursor, encoding: "uleb128" | "sleb128" | "zigzag"): number {
  let result = 0;
  let shift = 0;
  let byte = 0;
  while (true) {
    if (cur.offset >= cur.bytes.byteLength) {
      throw new RangeError(`Unexpected EOF reading varint (${encoding}) at offset ${cur.offset}`);
    }
    byte = cur.bytes[cur.offset++]!;
    result |= (byte & 0x7f) << shift;
    shift += 7;
    if ((byte & 0x80) === 0) break;
    if (shift > 35) throw new RangeError(`Varint (${encoding}) exceeds 32-bit range`);
  }
  if (encoding === "uleb128") return result >>> 0;
  if (encoding === "sleb128") {
    if (shift < 32 && (byte & 0x40) !== 0) result |= ~0 << shift;
    return result | 0;
  }
  const u = result >>> 0;
  return (u >>> 1) ^ -(u & 1);
}

function writeVarintValue(
  out: ByteBuilder,
  encoding: "uleb128" | "sleb128" | "zigzag",
  rawVal: number,
  endian: Endianness,
): void {
  const n = Math.trunc(rawVal);
  if (encoding === "uleb128") {
    let u = n >>> 0;
    do {
      let b = u & 0x7f;
      u >>>= 7;
      if (u !== 0) b |= 0x80;
      out.writeScalar("u8", b, endian);
    } while (u !== 0);
  } else if (encoding === "sleb128") {
    let v = n | 0;
    let more = true;
    while (more) {
      let b = v & 0x7f;
      v >>= 7;
      if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) more = false;
      else b |= 0x80;
      out.writeScalar("u8", b, endian);
    }
  } else {
    let u = ((n << 1) ^ (n >> 31)) >>> 0;
    do {
      let b = u & 0x7f;
      u >>>= 7;
      if (u !== 0) b |= 0x80;
      out.writeScalar("u8", b, endian);
    } while (u !== 0);
  }
}

function decodeNode(
  node: BinaryCodecNode,
  cur: ByteCursor,
  endian: Endianness,
  scope: Record<string, unknown>,
): unknown {
  switch (node.kind) {
    case "scalar":
      return cur.readScalar(node.scalar, node.endian ?? endian);

    case "fixedStr": {
      const raw = cur.readBytes(node.byteLength);
      const str = textDecoder.decode(raw);
      if (!node.trim) return str;
      let end = str.length;
      const pad = node.padChar;
      while (end > 0) {
        const ch = str[end - 1]!;
        if (ch === "\0" || ch === pad || (pad === " " && /\s/.test(ch))) {
          end--;
        } else {
          break;
        }
      }
      return str.slice(0, end);
    }

    case "lenPrefixedStr": {
      const len =
        node.lengthCodec === "uleb128"
          ? readVarintValue(cur, "uleb128")
          : Number(cur.readScalar(node.lengthCodec, node.endian ?? endian));
      const raw = cur.readBytes(len);
      return textDecoder.decode(raw);
    }

    case "asciiInt": {
      const raw = cur.readBytes(node.byteLength);
      const txt = textDecoder.decode(raw).replace(/\0/g, "").trim();
      if (!txt) return 0;
      const n = Number.parseInt(txt, node.radix);
      return Number.isFinite(n) ? n : 0;
    }

    case "bytes": {
      const len = evalIntExpr(node.length, scope);
      return cur.readBytes(len);
    }

    case "magic": {
      const raw = cur.readBytes(node.expected.byteLength);
      for (let i = 0; i < node.expected.byteLength; i++) {
        if (raw[i] !== node.expected[i]) {
          throw new Error(
            `Binary magic mismatch at offset ${cur.offset - node.expected.byteLength}: expected ${node.ascii ?? [...node.expected].join(",")}`,
          );
        }
      }
      return node.ascii ?? raw;
    }

    case "align": {
      if (!Number.isInteger(node.alignment) || node.alignment <= 0) {
        throw new RangeError(`Invalid binary alignment: ${node.alignment} (must be a positive integer)`);
      }
      const rem = cur.offset % node.alignment;
      if (rem !== 0) {
        cur.skip(node.alignment - rem);
      }
      return undefined;
    }

    case "endian":
      return decodeNode(node.inner, cur, node.endian, scope);

    case "fortranRecord": {
      const markerKind: BinaryScalarKind = node.markerBytes === 8 ? "u64" : "u32";
      const recLen = Number(cur.readScalar(markerKind, endian));
      const payloadBytes = cur.readBytes(recLen);
      const trailLen = Number(cur.readScalar(markerKind, endian));
      if (trailLen !== recLen) {
        throw new Error(`Fortran record length mismatch: leading=${recLen}, trailing=${trailLen}`);
      }
      const subCur = new ByteCursor(payloadBytes);
      return decodeNode(node.inner, subCur, endian, scope);
    }

    case "bitfield": {
      const raw = cur.readBytes(node.totalBytes);
      const bfEndian = node.endian ?? endian;
      const out: Record<string, number> = {};
      if (bfEndian === "be") {
        let bitPos = 0;
        for (const f of node.fields) {
          let val = 0;
          for (let i = 0; i < f.bits; i++) {
            const byteIdx = bitPos >>> 3;
            const bitIdx = 7 - (bitPos & 7);
            val = val * 2 + ((raw[byteIdx]! >>> bitIdx) & 1);
            bitPos++;
          }
          out[f.name] = val;
        }
      } else {
        let bitPos = 0;
        for (const f of node.fields) {
          let val = 0;
          for (let i = 0; i < f.bits; i++) {
            const byteIdx = bitPos >>> 3;
            const bitIdx = bitPos & 7;
            if ((raw[byteIdx]! >>> bitIdx) & 1) {
              val += 2 ** i;
            }
            bitPos++;
          }
          out[f.name] = val;
        }
      }
      return out;
    }

    case "cstr": {
      const start = cur.offset;
      let nul = start;
      while (nul < cur.bytes.byteLength && cur.bytes[nul] !== 0) nul++;
      if (nul >= cur.bytes.byteLength) {
        throw new RangeError(`Unexpected EOF scanning for NUL-terminated cstr at offset ${start}`);
      }
      const slice = cur.bytes.subarray(start, nul);
      cur.offset = nul + 1;
      if (node.encoding === "utf-8") return textDecoder.decode(slice);
      let s = "";
      for (let i = 0; i < slice.byteLength; i++) s += String.fromCharCode(slice[i]!);
      return s;
    }

    case "varint": {
      let result = 0;
      let shift = 0;
      let byte = 0;
      while (true) {
        if (cur.offset >= cur.bytes.byteLength) {
          throw new RangeError(`Unexpected EOF reading varint (${node.encoding}) at offset ${cur.offset}`);
        }
        byte = cur.bytes[cur.offset++]!;
        result |= (byte & 0x7f) << shift;
        shift += 7;
        if ((byte & 0x80) === 0) break;
        if (shift > 35) throw new RangeError(`Varint (${node.encoding}) exceeds 32-bit range`);
      }
      if (node.encoding === "uleb128") return result >>> 0;
      if (node.encoding === "sleb128") {
        if (shift < 32 && (byte & 0x40) !== 0) {
          result |= ~0 << shift;
        }
        return result | 0;
      }
      // zigzag
      const u = result >>> 0;
      return (u >>> 1) ^ -(u & 1);
    }

    case "sized": {
      const len = evalIntExpr(node.length, scope);
      const payload = cur.readBytes(len);
      const subCur = new ByteCursor(payload);
      return decodeNode(node.inner, subCur, endian, scope);
    }

    case "tlv": {
      const tlvEndian = node.endian ?? endian;
      const tag =
        typeof node.tagCodec === "string"
          ? cur.readScalar(node.tagCodec, tlvEndian)
          : decodeNode(node.tagCodec, cur, tlvEndian, scope);
      const len = Number(cur.readScalar(node.lengthCodec, tlvEndian));
      const payload = cur.readBytes(len);
      const key = String(tag);
      const branch = node.cases[key] ?? node.defaultCase;
      const value = branch ? decodeNode(branch, new ByteCursor(payload), tlvEndian, scope) : payload;
      return { tag, value };
    }

    case "struct": {
      const obj: Record<string, unknown> = {};
      const childScope: Record<string, unknown> = { ...scope };
      for (const f of node.fields) {
        const val = decodeNode(f.codec, cur, endian, childScope);
        obj[f.name] = val;
        childScope[f.name] = val;
      }
      return obj;
    }

    case "soaTable": {
      const count =
        node.countField !== undefined ? evalIntExpr(node.countField, scope) : Number(cur.readScalar("u32", endian));
      const cols: Record<string, unknown> = { count };
      for (const f of node.fields) {
        if (f.codec.kind === "scalar") {
          cols[f.name] = createTypedArrayForScalar(f.codec.scalar, count);
        } else {
          cols[f.name] = new Array(count);
        }
      }
      for (let row = 0; row < count; row++) {
        const rowScope: Record<string, unknown> = { ...scope };
        for (const f of node.fields) {
          const v = decodeNode(f.codec, cur, endian, rowScope);
          (cols[f.name] as Record<number, unknown>)[row] = v;
          rowScope[f.name] = v;
        }
      }
      return cols;
    }

    case "repeat": {
      const count = evalIntExpr(node.count, scope);
      const arr: unknown[] = new Array(count);
      for (let i = 0; i < count; i++) {
        arr[i] = decodeNode(node.item, cur, endian, scope);
      }
      return arr;
    }

    case "repeatUntilEof": {
      const arr: unknown[] = [];
      while (cur.remaining > 0) {
        arr.push(decodeNode(node.item, cur, endian, scope));
      }
      return arr;
    }

    case "when": {
      if (evalPredicate(node.predicate, scope)) {
        return decodeNode(node.inner, cur, endian, scope);
      }
      return undefined;
    }

    case "switchOn": {
      const key = String(resolveScopePath(scope, node.field) ?? "");
      const branch = node.cases[key] ?? node.defaultCase;
      return branch ? decodeNode(branch, cur, endian, scope) : undefined;
    }

    case "atOffset": {
      const targetOff = evalIntExpr(node.offset, scope);
      const savedOff = cur.offset;
      cur.offset = targetOff;
      try {
        return decodeNode(node.inner, cur, endian, scope);
      } finally {
        cur.offset = savedOff;
      }
    }

    case "checksum": {
      const csEndian = node.endian ?? endian;
      const startOff = evalIntExpr(node.range.start, scope);
      const endOff = node.range.end !== undefined ? evalIntExpr(node.range.end, scope) : cur.offset;
      let expectedVal: number;
      if (node.target === "ascii-octal-8") {
        const raw = cur.readBytes(8);
        const txt = textDecoder.decode(raw).replace(/\0/g, "").trim();
        expectedVal = txt ? Number.parseInt(txt, 8) : 0;
      } else {
        expectedVal = Number(cur.readScalar(node.target, csEndian));
      }
      if (node.verify !== false) {
        const actual = computeChecksumByAlgo(node.algo, cur.bytes, startOff, endOff);
        if (actual !== expectedVal) {
          throw new Error(
            `Checksum (${node.algo}) mismatch over [${startOff}..${endOff}]: expected 0x${expectedVal.toString(16)}, computed 0x${actual.toString(16)}.`,
          );
        }
      }
      return expectedVal;
    }

    case "typedArray": {
      const count = evalIntExpr(node.count, scope);
      const taEndian = node.endian ?? endian;
      const arr = readTypedArrayBulk(cur.bytes, cur.offset, node.scalar, count, taEndian);
      cur.offset += arr.byteLength;
      return arr;
    }

    case "compressed": {
      const len = evalIntExpr(node.length, scope);
      const compBytes = cur.readBytes(len);
      const raw =
        node.algo === "deflate"
          ? pako.inflateRaw(compBytes)
          : node.algo === "gzip"
            ? pako.ungzip(compBytes)
            : pako.inflate(compBytes);
      return decodeNode(node.inner, new ByteCursor(raw), endian, scope);
    }

    case "base64": {
      const len = evalIntExpr(node.length, scope);
      const b64Str = textDecoder.decode(cur.readBytes(len)).trim();
      const raw = Uint8Array.from(Buffer.from(b64Str, "base64"));
      return decodeNode(node.inner, new ByteCursor(raw), endian, scope);
    }

    case "modal": {
      let modalMap = scope["__modal"] as Record<string, unknown> | undefined;
      if (!modalMap) {
        modalMap = {};
        scope["__modal"] = modalMap;
      }
      const val = decodeNode(node.inner, cur, endian, scope);
      if (val !== undefined) {
        modalMap[node.register] = val;
        return val;
      }
      return modalMap[node.register];
    }

    case "deltaArray": {
      const count = evalIntExpr(node.count, scope);
      const totalElems = count * node.dimensions;
      const deEndian = node.endian ?? endian;
      const isFloat = node.element === "f32" || node.element === "f64";
      const out = isFloat ? new Float64Array(totalElems) : new Int32Array(totalElems);
      const acc = new Float64Array(node.dimensions);
      for (let i = 0; i < count; i++) {
        for (let d = 0; d < node.dimensions; d++) {
          const delta =
            node.element === "sleb128" || node.element === "zigzag"
              ? readVarintValue(cur, node.element)
              : Number(cur.readScalar(node.element, deEndian));
          acc[d] = acc[d]! + delta;
          out[i * node.dimensions + d] = acc[d]!;
        }
      }
      return out;
    }

    case "repeatUntil": {
      const arr: unknown[] = [];
      const stop = node.stop;
      const modalRef = (scope["__modal"] as Record<string, unknown> | undefined) ?? {};
      scope["__modal"] = modalRef;
      while (cur.remaining > 0) {
        if (stop.kind === "tag") {
          const sk = stop.tagScalar ?? "u8";
          const sz = scalarByteSize(sk);
          if (cur.remaining < sz) break;
          const saved = cur.offset;
          const peekVal = Number(cur.readScalar(sk, endian));
          if (peekVal === stop.tag) break;
          cur.offset = saved;
        } else if (stop.kind === "zeroBlock") {
          if (cur.remaining < stop.size) break;
          let allZero = true;
          for (let i = 0; i < stop.size; i++) {
            if (cur.bytes[cur.offset + i] !== 0) {
              allZero = false;
              break;
            }
          }
          if (allZero) {
            cur.offset += stop.size;
            break;
          }
        }
        const item = decodeNode(node.item, cur, endian, scope);
        if (stop.kind === "predicate") {
          const itemScope =
            typeof item === "object" && item !== null ? { ...scope, ...(item as Record<string, unknown>) } : scope;
          if (evalPredicate(stop.predicate, itemScope)) {
            arr.push(item);
            break;
          }
        }
        arr.push(item);
      }
      return arr;
    }

    case "btreeIndex": {
      const src = scope[node.sourceTable];
      const idx = new LinearBTreeIndex<number | string>(node.order ?? 64);
      const keys: Array<number | string> = [];
      const vals: number[] = [];
      if (Array.isArray(src)) {
        src.forEach((row, i) => {
          const r = row as Record<string, unknown>;
          keys.push(node.keyType === "str" ? String(r[node.keyField] ?? "") : Number(r[node.keyField] ?? 0));
          vals.push(node.valueField ? Number(r[node.valueField] ?? i) : i);
        });
      } else if (src && typeof src === "object" && "count" in src) {
        const tbl = src as Record<string, unknown>;
        const cnt = Number(tbl["count"] ?? 0);
        const kCol = tbl[node.keyField] as ArrayLike<number | string> | undefined;
        const vCol = node.valueField ? (tbl[node.valueField] as ArrayLike<number> | undefined) : undefined;
        for (let i = 0; i < cnt; i++) {
          keys.push(kCol ? (node.keyType === "str" ? String(kCol[i] ?? "") : Number(kCol[i] ?? 0)) : i);
          vals.push(vCol ? Number(vCol[i] ?? i) : i);
        }
      }
      return idx.build(keys, vals);
    }

    case "rtreeIndex": {
      const src = scope[node.sourceTable];
      const rtree = new LinearRTreeIndex(node.dimensions, node.nodeCapacity ?? 16);
      const boxes: SpatialBox[] = [];
      const bf = node.boundsFields;
      if (Array.isArray(src)) {
        src.forEach((row, i) => {
          const r = row as Record<string, unknown>;
          boxes.push({
            index: i,
            minX: Number(r[bf.minX] ?? 0),
            minY: Number(r[bf.minY] ?? 0),
            maxX: Number(r[bf.maxX] ?? 0),
            maxY: Number(r[bf.maxY] ?? 0),
            ...(bf.minZ ? { minZ: Number(r[bf.minZ] ?? 0) } : {}),
            ...(bf.maxZ ? { maxZ: Number(r[bf.maxZ] ?? 0) } : {}),
          });
        });
      } else if (src && typeof src === "object" && "count" in src) {
        const tbl = src as Record<string, unknown>;
        const cnt = Number(tbl["count"] ?? 0);
        const x0 = tbl[bf.minX] as ArrayLike<number>;
        const y0 = tbl[bf.minY] as ArrayLike<number>;
        const x1 = tbl[bf.maxX] as ArrayLike<number>;
        const y1 = tbl[bf.maxY] as ArrayLike<number>;
        const z0 = bf.minZ ? (tbl[bf.minZ] as ArrayLike<number>) : undefined;
        const z1 = bf.maxZ ? (tbl[bf.maxZ] as ArrayLike<number>) : undefined;
        for (let i = 0; i < cnt; i++) {
          boxes.push({
            index: i,
            minX: Number(x0?.[i] ?? 0),
            minY: Number(y0?.[i] ?? 0),
            maxX: Number(x1?.[i] ?? 0),
            maxY: Number(y1?.[i] ?? 0),
            ...(z0 ? { minZ: Number(z0[i] ?? 0) } : {}),
            ...(z1 ? { maxZ: Number(z1[i] ?? 0) } : {}),
          });
        }
      }
      return rtree.build(boxes);
    }
  }
}

function encodeNode(
  node: BinaryCodecNode,
  val: unknown,
  out: ByteBuilder,
  endian: Endianness,
  scope: Record<string, unknown>,
  enc: EncodeState = createEncodeState(),
): void {
  switch (node.kind) {
    case "scalar":
      out.writeScalar(node.scalar, (val as number | bigint) ?? 0, node.endian ?? endian);
      return;

    case "fixedStr": {
      const encoded = textEncoder.encode(String(val ?? ""));
      const padByte = node.padChar.charCodeAt(0) & 0xff;
      const fixed = new Uint8Array(node.byteLength);
      fixed.fill(padByte);
      fixed.set(encoded.subarray(0, Math.min(encoded.byteLength, node.byteLength)));
      out.writeBytes(fixed);
      return;
    }

    case "lenPrefixedStr": {
      const encoded = textEncoder.encode(String(val ?? ""));
      if (node.lengthCodec === "uleb128") {
        writeVarintValue(out, "uleb128", encoded.byteLength, node.endian ?? endian);
      } else {
        out.writeScalar(node.lengthCodec, encoded.byteLength, node.endian ?? endian);
      }
      out.writeBytes(encoded);
      return;
    }

    case "asciiInt": {
      const n = Math.trunc(Number(val ?? 0));
      const rawStr = Math.max(0, n).toString(node.radix);
      const buf = new Uint8Array(node.byteLength);
      if (node.radix === 8 && node.byteLength >= 2) {
        const digits = rawStr.padStart(node.byteLength - 1, "0").slice(-(node.byteLength - 1));
        for (let i = 0; i < digits.length; i++) buf[i] = digits.charCodeAt(i);
        buf[node.byteLength - 1] = 0;
      } else {
        const digits = rawStr.padStart(node.byteLength, "0").slice(-node.byteLength);
        for (let i = 0; i < digits.length; i++) buf[i] = digits.charCodeAt(i);
      }
      out.writeBytes(buf);
      return;
    }

    case "bytes": {
      const b = val instanceof Uint8Array ? val : new Uint8Array(0);
      out.writeBytes(b);
      return;
    }

    case "magic":
      out.writeBytes(node.expected);
      return;

    case "align": {
      if (!Number.isInteger(node.alignment) || node.alignment <= 0) {
        throw new RangeError(`Invalid binary alignment: ${node.alignment} (must be a positive integer)`);
      }
      const rem = out.length % node.alignment;
      if (rem !== 0) {
        out.writeBytes(new Uint8Array(node.alignment - rem));
      }
      return;
    }

    case "endian":
      encodeNode(node.inner, val, out, node.endian, scope, enc);
      return;

    case "fortranRecord": {
      const markerKind: BinaryScalarKind = node.markerBytes === 8 ? "u64" : "u32";
      const subOut = new ByteBuilder(256);
      encodeNode(node.inner, val, subOut, endian, scope, enc);
      const payload = subOut.finish();
      out.writeScalar(markerKind, payload.byteLength, endian);
      out.writeBytes(payload);
      out.writeScalar(markerKind, payload.byteLength, endian);
      return;
    }

    case "bitfield": {
      const obj = (val ?? {}) as Record<string, number>;
      const raw = new Uint8Array(node.totalBytes);
      const bfEndian = node.endian ?? endian;
      if (bfEndian === "be") {
        let bitPos = 0;
        for (const f of node.fields) {
          const fv = Math.trunc(Number(obj[f.name] ?? 0));
          for (let i = f.bits - 1; i >= 0; i--) {
            const byteIdx = bitPos >>> 3;
            const bitIdx = 7 - (bitPos & 7);
            if ((fv >>> i) & 1) {
              raw[byteIdx] = raw[byteIdx]! | (1 << bitIdx);
            }
            bitPos++;
          }
        }
      } else {
        let bitPos = 0;
        for (const f of node.fields) {
          const fv = Math.trunc(Number(obj[f.name] ?? 0));
          for (let i = 0; i < f.bits; i++) {
            const byteIdx = bitPos >>> 3;
            const bitIdx = bitPos & 7;
            if ((fv >>> i) & 1) {
              raw[byteIdx] = raw[byteIdx]! | (1 << bitIdx);
            }
            bitPos++;
          }
        }
      }
      out.writeBytes(raw);
      return;
    }

    case "cstr": {
      const s = String(val ?? "");
      if (node.encoding === "utf-8") {
        out.writeBytes(textEncoder.encode(s));
      } else {
        const buf = new Uint8Array(s.length);
        for (let i = 0; i < s.length; i++) buf[i] = s.charCodeAt(i) & 0xff;
        out.writeBytes(buf);
      }
      out.writeScalar("u8", 0, endian);
      return;
    }

    case "varint": {
      const n = Math.trunc(Number(val ?? 0));
      if (node.encoding === "uleb128") {
        let u = n >>> 0;
        do {
          let b = u & 0x7f;
          u >>>= 7;
          if (u !== 0) b |= 0x80;
          out.writeScalar("u8", b, endian);
        } while (u !== 0);
      } else if (node.encoding === "sleb128") {
        let v = n | 0;
        let more = true;
        while (more) {
          let b = v & 0x7f;
          v >>= 7;
          if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
            more = false;
          } else {
            b |= 0x80;
          }
          out.writeScalar("u8", b, endian);
        }
      } else {
        // zigzag
        let u = ((n << 1) ^ (n >> 31)) >>> 0;
        do {
          let b = u & 0x7f;
          u >>>= 7;
          if (u !== 0) b |= 0x80;
          out.writeScalar("u8", b, endian);
        } while (u !== 0);
      }
      return;
    }

    case "sized": {
      const expectedLen = evalIntExpr(node.length, scope);
      const subOut = new ByteBuilder(Math.max(16, expectedLen));
      encodeNode(node.inner, val, subOut, endian, scope);
      const payload = subOut.finish();
      if (payload.byteLength > expectedLen) {
        throw new RangeError(
          `Sized codec payload (${payload.byteLength} bytes) exceeds declared length (${expectedLen} bytes).`,
        );
      }
      out.writeBytes(payload);
      if (payload.byteLength < expectedLen) {
        out.writeBytes(new Uint8Array(expectedLen - payload.byteLength));
      }
      return;
    }

    case "tlv": {
      const tlvEndian = node.endian ?? endian;
      const obj = (val ?? {}) as { tag?: unknown; value?: unknown };
      if (typeof node.tagCodec === "string") {
        out.writeScalar(node.tagCodec, (obj.tag as number | bigint) ?? 0, tlvEndian);
      } else {
        encodeNode(node.tagCodec, obj.tag, out, tlvEndian, scope);
      }
      const key = String(obj.tag ?? "");
      const branch = node.cases[key] ?? node.defaultCase;
      let payload: Uint8Array;
      if (branch) {
        const subOut = new ByteBuilder(64);
        encodeNode(branch, obj.value, subOut, tlvEndian, scope);
        payload = subOut.finish();
      } else {
        payload = obj.value instanceof Uint8Array ? obj.value : new Uint8Array(0);
      }
      out.writeScalar(node.lengthCodec, payload.byteLength, tlvEndian);
      out.writeBytes(payload);
      return;
    }

    case "struct": {
      const obj = (val ?? {}) as Record<string, unknown>;
      const childScope: Record<string, unknown> = { ...scope, ...obj };
      for (const f of node.fields) {
        if (f.codec.kind === "scalar") {
          enc.fieldOffsets.set(f.name, {
            offset: out.length,
            kind: f.codec.scalar,
            endian: f.codec.endian ?? endian,
          });
        } else if (f.codec.kind === "endian" && f.codec.inner.kind === "scalar") {
          enc.fieldOffsets.set(f.name, {
            offset: out.length,
            kind: f.codec.inner.scalar,
            endian: f.codec.endian,
          });
        }
        encodeNode(f.codec, obj[f.name], out, endian, childScope, enc);
      }
      return;
    }

    case "soaTable": {
      const cols = (val ?? {}) as Record<string, unknown>;
      const count =
        cols["count"] !== undefined
          ? Number(cols["count"])
          : node.countField !== undefined
            ? evalIntExpr(node.countField, scope)
            : 0;
      if (node.countField === undefined) {
        out.writeScalar("u32", count, endian);
      }
      for (let row = 0; row < count; row++) {
        const rowScope: Record<string, unknown> = { ...scope };
        for (const f of node.fields) {
          const col = cols[f.name] as Record<number, unknown> | undefined;
          const cell = col ? col[row] : undefined;
          rowScope[f.name] = cell;
          encodeNode(f.codec, cell, out, endian, rowScope, enc);
        }
      }
      return;
    }

    case "repeat":
    case "repeatUntilEof": {
      const arr = Array.isArray(val) ? val : [];
      for (const item of arr) {
        encodeNode(node.item, item, out, endian, scope, enc);
      }
      return;
    }

    case "repeatUntil": {
      const arr = Array.isArray(val) ? val : [];
      for (const item of arr) {
        encodeNode(node.item, item, out, endian, scope, enc);
      }
      if (node.stop.kind === "tag") {
        out.writeScalar(node.stop.tagScalar ?? "u8", node.stop.tag, endian);
      } else if (node.stop.kind === "zeroBlock") {
        out.writeBytes(new Uint8Array(node.stop.size));
      }
      return;
    }

    case "when": {
      if (evalPredicate(node.predicate, scope)) {
        encodeNode(node.inner, val, out, endian, scope, enc);
      }
      return;
    }

    case "switchOn": {
      const key = String(resolveScopePath(scope, node.field) ?? "");
      const branch = node.cases[key] ?? node.defaultCase;
      if (branch) encodeNode(branch, val, out, endian, scope, enc);
      return;
    }

    case "atOffset": {
      const explicitOffset = typeof node.offset === "number" ? node.offset : undefined;
      enc.deferredOffsets.push({
        ...(node.backpatchField ? { backpatchField: node.backpatchField } : {}),
        ...(explicitOffset !== undefined ? { explicitOffset } : {}),
        node: node.inner,
        val,
        endian,
        scope,
      });
      return;
    }

    case "checksum": {
      const csEndian = node.endian ?? endian;
      const patchOffset = out.length;
      if (node.target === "ascii-octal-8") {
        out.writeBytes(new Uint8Array(8).fill(32));
      } else {
        out.writeScalar(node.target, 0, csEndian);
      }
      enc.deferredChecksums.push({
        patchOffset,
        algo: node.algo,
        startExpr: node.range.start,
        ...(node.range.end !== undefined ? { endExpr: node.range.end } : {}),
        target: node.target,
        endian: csEndian,
        scope,
      });
      return;
    }

    case "typedArray": {
      const taEndian = node.endian ?? endian;
      const arr = (val ?? []) as ArrayLike<number | bigint> | TypedArrayResult;
      out.writeBytes(writeTypedArrayBulk(arr, node.scalar, taEndian));
      return;
    }

    case "compressed": {
      const subOut = new ByteBuilder(256);
      encodeNode(node.inner, val, subOut, endian, scope, createEncodeState());
      const raw = subOut.finish();
      const comp =
        node.algo === "deflate" ? pako.deflateRaw(raw) : node.algo === "gzip" ? pako.gzip(raw) : pako.deflate(raw);
      out.writeBytes(comp);
      if (typeof node.length === "string") {
        const slot = enc.fieldOffsets.get(node.length);
        if (slot) {
          out.patchScalar(slot.offset, slot.kind, comp.byteLength, slot.endian);
        }
      }
      return;
    }

    case "base64": {
      const subOut = new ByteBuilder(256);
      encodeNode(node.inner, val, subOut, endian, scope, createEncodeState());
      const raw = subOut.finish();
      const b64 = Buffer.from(raw).toString("base64");
      const b64Bytes = textEncoder.encode(b64);
      out.writeBytes(b64Bytes);
      if (typeof node.length === "string") {
        const slot = enc.fieldOffsets.get(node.length);
        if (slot) {
          out.patchScalar(slot.offset, slot.kind, b64Bytes.byteLength, slot.endian);
        }
      }
      return;
    }

    case "modal": {
      if (val !== undefined) {
        enc.modal[node.register] = val;
        encodeNode(node.inner, val, out, endian, scope, enc);
      }
      return;
    }

    case "deltaArray": {
      const arr = (val ?? []) as ArrayLike<number>;
      const deEndian = node.endian ?? endian;
      const count = Math.floor(arr.length / node.dimensions);
      const prev = new Float64Array(node.dimensions);
      for (let i = 0; i < count; i++) {
        for (let d = 0; d < node.dimensions; d++) {
          const curVal = Number(arr[i * node.dimensions + d] ?? 0);
          const delta = curVal - prev[d]!;
          prev[d] = curVal;
          if (node.element === "sleb128" || node.element === "zigzag") {
            writeVarintValue(out, node.element, Math.round(delta), deEndian);
          } else {
            out.writeScalar(node.element, delta, deEndian);
          }
        }
      }
      return;
    }

    case "btreeIndex":
    case "rtreeIndex":
      // In-memory indexes emit 0 wire bytes
      return;
  }
}

/**
 * Finds the trailing streamable field (`repeatUntilEof` or `repeat`) in a root struct.
 */
function findStreamableSplit(def: BinaryCodecDefinition): {
  headerFields: BinaryFieldDef[];
  streamField: BinaryFieldDef;
  itemCodec: BinaryCodecNode;
} | null {
  const fields = def.root.fields;
  if (fields.length === 0) return null;
  const last = fields[fields.length - 1]!;
  if (last.codec.kind === "repeatUntilEof") {
    return { headerFields: fields.slice(0, -1), streamField: last, itemCodec: last.codec.item };
  }
  if (last.codec.kind === "repeat") {
    return { headerFields: fields.slice(0, -1), streamField: last, itemCodec: last.codec.item };
  }
  return null;
}

function resolveDynamicByteSize(node: BinaryCodecNode, scope: Record<string, unknown>): number | null {
  const s = staticByteSize(node);
  if (s !== null) return s;
  switch (node.kind) {
    case "bytes":
    case "sized": {
      const len = evalIntExpr(node.length, scope);
      return Number.isFinite(len) ? len : null;
    }
    case "endian":
      return resolveDynamicByteSize(node.inner, scope);
    case "fortranRecord": {
      const inner = resolveDynamicByteSize(node.inner, scope);
      return inner !== null ? inner + node.markerBytes * 2 : null;
    }
    case "struct": {
      let total = 0;
      for (const f of node.fields) {
        const fs = resolveDynamicByteSize(f.codec, scope);
        if (fs === null) return null;
        total += fs;
      }
      return total;
    }
    case "repeat": {
      const count = evalIntExpr(node.count, scope);
      if (!Number.isFinite(count)) return null;
      const itemSize = resolveDynamicByteSize(node.item, scope);
      return itemSize !== null ? count * itemSize : null;
    }
    default:
      return null;
  }
}

/**
 * Creates a bidirectional runtime binary codec supporting `decode`, `encode`,
 * resumable chunked `decodeStream`, and O(1) `readSlice` seeking.
 */
export function createRuntimeBinaryCodec<T extends Record<string, unknown> = Record<string, unknown>>(
  definition: BinaryCodecDefinition,
): RuntimeBinaryCodec<T> {
  return {
    definition,

    decode(bytes: Uint8Array): T {
      const cur = new ByteCursor(bytes);
      return decodeNode(definition.root, cur, definition.endian, {}) as T;
    },

    encode(value: T): Uint8Array {
      const out = new ByteBuilder();
      const enc = createEncodeState();
      encodeNode(definition.root, value, out, definition.endian, value, enc);

      // Flush deferred atOffset blocks & backpatch header offset slots
      for (const def of enc.deferredOffsets) {
        if (def.explicitOffset !== undefined && def.explicitOffset > out.length) {
          out.writeBytes(new Uint8Array(def.explicitOffset - out.length));
        }
        const writtenAt = out.length;
        if (def.backpatchField) {
          const slot = enc.fieldOffsets.get(def.backpatchField);
          if (slot) out.patchScalar(slot.offset, slot.kind, writtenAt, slot.endian);
        }
        encodeNode(def.node, def.val, out, def.endian, def.scope, enc);
      }

      // Flush deferred checksums once full payload is written
      for (const cs of enc.deferredChecksums) {
        const startOff = evalIntExpr(cs.startExpr, cs.scope);
        const endOff = cs.endExpr !== undefined ? evalIntExpr(cs.endExpr, cs.scope) : cs.patchOffset;
        const val = computeChecksumByAlgo(cs.algo, out.viewBytes(), startOff, endOff);
        if (cs.target === "ascii-octal-8") {
          const oct = val.toString(8).padStart(6, "0").slice(-6) + "\0 ";
          out.patchBytes(cs.patchOffset, textEncoder.encode(oct));
        } else {
          out.patchScalar(cs.patchOffset, cs.target, val, cs.endian);
        }
      }

      return out.finish();
    },

    async decodeStream<TFrame = Record<string, unknown>>(
      chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
      onFrame: (frame: TFrame, index: number) => void | Promise<void>,
    ): Promise<StreamDecodeResult> {
      const split = findStreamableSplit(definition);
      if (!split) {
        throw new Error(`Codec '${definition.name}' does not end with a streamable repeat/repeatUntilEof field.`);
      }

      let carry: Uint8Array = new Uint8Array(0);
      let headerParsed = false;
      let header: Record<string, unknown> = {};
      let framesEmitted = 0;
      const headerStruct: BinaryCodecNode = { kind: "struct", fields: split.headerFields };

      const appendChunk = (chunk: Uint8Array) => {
        if (carry.byteLength === 0) {
          carry = chunk;
          return;
        }
        const next = new Uint8Array(carry.byteLength + chunk.byteLength);
        next.set(carry);
        next.set(chunk, carry.byteLength);
        carry = next;
      };

      const drain = async () => {
        if (carry.byteLength === 0) return;
        const cur = new ByteCursor(carry);

        if (!headerParsed) {
          const savedOffset = cur.offset;
          try {
            header = decodeNode(headerStruct, cur, definition.endian, {}) as Record<string, unknown>;
            headerParsed = true;
          } catch (err) {
            if (err instanceof RangeError) {
              cur.offset = savedOffset;
              return; // wait for more header bytes
            }
            throw err;
          }
        }

        const maxFrames =
          split.streamField.codec.kind === "repeat" ? evalIntExpr(split.streamField.codec.count, header) : Infinity;

        while (cur.remaining > 0 && framesEmitted < maxFrames) {
          const frameStart = cur.offset;
          let frame: TFrame;
          try {
            frame = decodeNode(split.itemCodec, cur, definition.endian, header) as TFrame;
          } catch (err) {
            if (err instanceof RangeError) {
              cur.offset = frameStart;
              break; // partial record across chunk boundary
            }
            throw err;
          }
          if (cur.offset === frameStart) {
            throw new Error(
              `Codec '${definition.name}' stream item consumed 0 bytes at frame ${framesEmitted}; aborting to prevent infinite loop.`,
            );
          }
          await onFrame(frame, framesEmitted++);
        }

        if (cur.offset > 0) {
          carry = cur.remaining > 0 ? carry.slice(cur.offset) : new Uint8Array(0);
        }
      };

      for await (const chunk of chunks as AsyncIterable<Uint8Array>) {
        if (chunk.byteLength === 0) continue;
        appendChunk(chunk);
        await drain();
      }
      await drain();

      if (!headerParsed && carry.byteLength > 0) {
        throw new RangeError(
          `Unexpected EOF in codec '${definition.name}': incomplete header (${carry.byteLength} trailing bytes).`,
        );
      }
      if (headerParsed && carry.byteLength > 0) {
        const maxFrames =
          split.streamField.codec.kind === "repeat" ? evalIntExpr(split.streamField.codec.count, header) : Infinity;
        if (framesEmitted < maxFrames) {
          throw new RangeError(
            `Unexpected EOF in codec '${definition.name}': truncated frame after ${framesEmitted} frames (${carry.byteLength} trailing bytes).`,
          );
        }
      }

      return { header, framesEmitted };
    },

    async readSlice<TFrame = Record<string, unknown>>(
      reader: RandomAccessReader,
      startIndex: number,
      count: number,
    ): Promise<{ header: Record<string, unknown>; frames: TFrame[] }> {
      if (!Number.isInteger(startIndex) || startIndex < 0) {
        throw new RangeError(`readSlice startIndex must be a non-negative integer, got ${startIndex}`);
      }
      const split = findStreamableSplit(definition);
      if (!split) {
        throw new Error(`Codec '${definition.name}' does not support fixed-stride slicing.`);
      }

      // Read initial probe to decode header (grow if variable-length header exceeds initial 4KB)
      let probeSize = Math.min(reader.byteLength, 4096);
      let header: Record<string, unknown> = {};
      let headerByteLen = 0;
      const headerStruct: BinaryCodecNode = { kind: "struct", fields: split.headerFields };

      while (true) {
        const probe = await reader.read(0, probeSize);
        const cur = new ByteCursor(probe);
        try {
          header = decodeNode(headerStruct, cur, definition.endian, {}) as Record<string, unknown>;
          headerByteLen = cur.offset;
          break;
        } catch (err) {
          if (err instanceof RangeError && probeSize < reader.byteLength) {
            probeSize = Math.min(reader.byteLength, probeSize * 2);
            continue;
          }
          throw err;
        }
      }

      const stride = resolveDynamicByteSize(split.itemCodec, header);
      if (stride === null || stride <= 0) {
        throw new Error(`Codec '${definition.name}' stream item does not have a determinable fixed stride.`);
      }

      const maxFrames =
        split.streamField.codec.kind === "repeat" ? evalIntExpr(split.streamField.codec.count, header) : Infinity;

      const startOffset = headerByteLen + startIndex * stride;
      if (startOffset >= reader.byteLength || count <= 0 || startIndex >= maxFrames) {
        return { header, frames: [] };
      }

      const fileRecords = Math.floor((reader.byteLength - startOffset) / stride);
      const declaredRemaining = Number.isFinite(maxFrames) ? Math.max(0, maxFrames - startIndex) : fileRecords;
      const availableRecords = Math.min(fileRecords, declaredRemaining);
      const toRead = Math.min(count, availableRecords);
      if (toRead <= 0) {
        return { header, frames: [] };
      }
      const sliceBytes = await reader.read(startOffset, toRead * stride);
      const cur = new ByteCursor(sliceBytes);
      const frames: TFrame[] = [];
      for (let i = 0; i < toRead; i++) {
        frames.push(decodeNode(split.itemCodec, cur, definition.endian, header) as TFrame);
      }
      return { header, frames };
    },
  };
}

// ---------------------------------------------------------------------------
// AssemblyScript WASM Codec Codegen
// ---------------------------------------------------------------------------

function collectSoaTables(node: BinaryCodecNode, acc: BinarySoaTableCodec[] = []): BinarySoaTableCodec[] {
  if (node.kind === "soaTable") {
    acc.push(node);
  } else if (node.kind === "struct") {
    for (const f of node.fields) collectSoaTables(f.codec, acc);
  } else if (
    node.kind === "endian" ||
    node.kind === "fortranRecord" ||
    node.kind === "when" ||
    node.kind === "sized" ||
    node.kind === "atOffset" ||
    node.kind === "modal" ||
    node.kind === "compressed" ||
    node.kind === "base64"
  ) {
    collectSoaTables(node.inner, acc);
  } else if (node.kind === "repeat" || node.kind === "repeatUntilEof" || node.kind === "repeatUntil") {
    collectSoaTables(node.item, acc);
  } else if (node.kind === "switchOn") {
    for (const c of Object.values(node.cases)) collectSoaTables(c, acc);
    if (node.defaultCase) collectSoaTables(node.defaultCase, acc);
  }
  return acc;
}

function collectTypedArrays(
  node: BinaryCodecNode,
  acc: Array<{ name: string; scalar: BinaryScalarKind; count: BinaryExpr; endian?: Endianness | undefined }> = [],
  fieldName = "",
): Array<{ name: string; scalar: BinaryScalarKind; count: BinaryExpr; endian?: Endianness | undefined }> {
  if (node.kind === "typedArray") {
    acc.push({ name: fieldName || `arr_${acc.length}`, scalar: node.scalar, count: node.count, endian: node.endian });
  } else if (node.kind === "struct") {
    for (const f of node.fields) collectTypedArrays(f.codec, acc, f.name);
  } else if (
    node.kind === "endian" ||
    node.kind === "fortranRecord" ||
    node.kind === "when" ||
    node.kind === "sized" ||
    node.kind === "atOffset" ||
    node.kind === "modal"
  ) {
    collectTypedArrays(node.inner, acc, fieldName);
  }
  return acc;
}

function collectIndexes(node: BinaryCodecNode): {
  btrees: BinaryBTreeIndexCodec[];
  rtrees: BinaryRTreeIndexCodec[];
} {
  const btrees: BinaryBTreeIndexCodec[] = [];
  const rtrees: BinaryRTreeIndexCodec[] = [];
  const visit = (n: BinaryCodecNode) => {
    if (n.kind === "btreeIndex") btrees.push(n);
    else if (n.kind === "rtreeIndex") rtrees.push(n);
    else if (n.kind === "struct") {
      for (const f of n.fields) visit(f.codec);
    } else if (
      n.kind === "endian" ||
      n.kind === "fortranRecord" ||
      n.kind === "when" ||
      n.kind === "sized" ||
      n.kind === "atOffset" ||
      n.kind === "modal"
    ) {
      visit(n.inner);
    }
  };
  visit(node);
  return { btrees, rtrees };
}

function hasChecksumNode(node: BinaryCodecNode): boolean {
  if (node.kind === "checksum") return true;
  if (node.kind === "struct") return node.fields.some((f) => hasChecksumNode(f.codec));
  if (
    node.kind === "endian" ||
    node.kind === "fortranRecord" ||
    node.kind === "when" ||
    node.kind === "sized" ||
    node.kind === "atOffset" ||
    node.kind === "modal"
  ) {
    return hasChecksumNode(node.inner);
  }
  return false;
}

function collectHeaderScalars(
  fields: readonly BinaryFieldDef[],
  acc: Array<{ name: string; scalar: BinaryScalarKind }> = [],
  seen = new Set<string>(),
): Array<{ name: string; scalar: BinaryScalarKind }> {
  const visit = (name: string, node: BinaryCodecNode) => {
    if (node.kind === "scalar") {
      if (!seen.has(name)) {
        seen.add(name);
        acc.push({ name, scalar: node.scalar });
      }
    } else if (node.kind === "asciiInt") {
      if (!seen.has(name)) {
        seen.add(name);
        acc.push({ name, scalar: "i32" });
      }
    } else if (
      node.kind === "when" ||
      node.kind === "endian" ||
      node.kind === "fortranRecord" ||
      node.kind === "sized" ||
      node.kind === "modal"
    ) {
      visit(name, node.inner);
    }
  };
  for (const f of fields) {
    visit(f.name, f.codec);
  }
  return acc;
}

function asExpr(expr: BinaryExpr): string {
  if (typeof expr === "number") return String(expr);
  if (typeof expr === "string") {
    if (expr.includes(".")) {
      throw new Error(
        `emitAssemblyScriptCodec: dotted field path '${expr}' is not supported in AssemblyScript codegen.`,
      );
    }
    return `hdr_${expr}`;
  }
  return `(${asExpr(expr.left)} ${expr.op} ${asExpr(expr.right)})`;
}

function asReadExpr(kind: BinaryScalarKind, endian: Endianness): string {
  const fn = kind.toUpperCase();
  return `read_${fn}_${endian.toUpperCase()}()`;
}

function asWriteStmt(kind: BinaryScalarKind, valExpr: string, endian: Endianness): string {
  const fn = kind.toUpperCase();
  return `write_${fn}_${endian.toUpperCase()}(${valExpr});`;
}

/**
 * Emits a self-contained AssemblyScript WASM codec module with linear-memory
 * SoA column tables, `decode`, `encode`, streaming `streamFeed`, and O(1) stride getters.
 */
export function emitAssemblyScriptCodec(def: BinaryCodecDefinition): string {
  const tables = collectSoaTables(def.root);
  const typedArrays = collectTypedArrays(def.root);
  const { btrees, rtrees } = collectIndexes(def.root);
  const useChecksums = hasChecksumNode(def.root);
  const headerScalars = collectHeaderScalars(def.root.fields);
  const split = findStreamableSplit(def);
  const lines: string[] = [];

  lines.push(`// AUTO-GENERATED by @modelscript/dsl codec-emitter — DO NOT EDIT`);
  lines.push(`// Codec: ${def.name} (endian: ${def.endian})`);
  lines.push(``);
  lines.push(`let inBuf: Uint8Array = new Uint8Array(0);`);
  lines.push(`let inPos: i32 = 0;`);
  lines.push(`let inLen: i32 = 0;`);
  lines.push(`let inErr: i32 = 0;`);
  lines.push(`let outBuf: Uint8Array = new Uint8Array(4096);`);
  lines.push(`let outPos: i32 = 0;`);
  lines.push(``);
  lines.push(`export function codec_allocInput(byteLen: i32): usize {`);
  lines.push(`  if (byteLen < 0) return 0;`);
  lines.push(`  if (inBuf.length < byteLen) inBuf = new Uint8Array(byteLen);`);
  lines.push(`  inLen = byteLen;`);
  lines.push(`  inPos = 0;`);
  lines.push(`  inErr = 0;`);
  lines.push(`  return inBuf.dataStart;`);
  lines.push(`}`);
  lines.push(``);
  lines.push(`export function codec_getOutputPtr(): usize { return outBuf.dataStart; }`);
  lines.push(`export function codec_getOutputLen(): i32 { return outPos; }`);
  lines.push(``);
  lines.push(`function ensureOut(extra: i32): void {`);
  lines.push(`  const needed: i32 = outPos + extra;`);
  lines.push(`  if (needed <= outBuf.length) return;`);
  lines.push(`  let cap: i32 = outBuf.length > 0 ? outBuf.length : 4096;`);
  lines.push(`  while (cap < needed && cap < 0x40000000) cap <<= 1;`);
  lines.push(`  if (cap < needed) cap = needed;`);
  lines.push(`  const next = new Uint8Array(cap);`);
  lines.push(`  memory.copy(next.dataStart, outBuf.dataStart, outPos);`);
  lines.push(`  outBuf = next;`);
  lines.push(`}`);
  lines.push(``);

  // Bounds-checked LE & BE scalar read/write helpers in linear memory
  lines.push(
    `@inline function read_U8_LE(): u8 { if (inPos + 1 > inLen) { inErr = -3; return 0; } const v = load<u8>(inBuf.dataStart + inPos); inPos += 1; return v; }`,
  );
  lines.push(
    `@inline function read_I8_LE(): i8 { if (inPos + 1 > inLen) { inErr = -3; return 0; } const v = load<i8>(inBuf.dataStart + inPos); inPos += 1; return v; }`,
  );
  lines.push(
    `@inline function read_U16_LE(): u16 { if (inPos + 2 > inLen) { inErr = -3; return 0; } const v = load<u16>(inBuf.dataStart + inPos); inPos += 2; return v; }`,
  );
  lines.push(
    `@inline function read_I16_LE(): i16 { if (inPos + 2 > inLen) { inErr = -3; return 0; } const v = load<i16>(inBuf.dataStart + inPos); inPos += 2; return v; }`,
  );
  lines.push(
    `@inline function read_U32_LE(): u32 { if (inPos + 4 > inLen) { inErr = -3; return 0; } const v = load<u32>(inBuf.dataStart + inPos); inPos += 4; return v; }`,
  );
  lines.push(
    `@inline function read_I32_LE(): i32 { if (inPos + 4 > inLen) { inErr = -3; return 0; } const v = load<i32>(inBuf.dataStart + inPos); inPos += 4; return v; }`,
  );
  lines.push(
    `@inline function read_U64_LE(): u64 { if (inPos + 8 > inLen) { inErr = -3; return 0; } const v = load<u64>(inBuf.dataStart + inPos); inPos += 8; return v; }`,
  );
  lines.push(
    `@inline function read_I64_LE(): i64 { if (inPos + 8 > inLen) { inErr = -3; return 0; } const v = load<i64>(inBuf.dataStart + inPos); inPos += 8; return v; }`,
  );
  lines.push(
    `@inline function read_F32_LE(): f32 { if (inPos + 4 > inLen) { inErr = -3; return 0.0; } const v = load<f32>(inBuf.dataStart + inPos); inPos += 4; return v; }`,
  );
  lines.push(
    `@inline function read_F64_LE(): f64 { if (inPos + 8 > inLen) { inErr = -3; return 0.0; } const v = load<f64>(inBuf.dataStart + inPos); inPos += 8; return v; }`,
  );
  lines.push(`@inline function read_U8_BE(): u8 { return read_U8_LE(); }`);
  lines.push(`@inline function read_I8_BE(): i8 { return read_I8_LE(); }`);
  lines.push(`@inline function read_U16_BE(): u16 { return bswap<u16>(read_U16_LE()); }`);
  lines.push(`@inline function read_I16_BE(): i16 { return bswap<i16>(read_I16_LE()); }`);
  lines.push(`@inline function read_U32_BE(): u32 { return bswap<u32>(read_U32_LE()); }`);
  lines.push(`@inline function read_I32_BE(): i32 { return bswap<i32>(read_I32_LE()); }`);
  lines.push(`@inline function read_U64_BE(): u64 { return bswap<u64>(read_U64_LE()); }`);
  lines.push(`@inline function read_I64_BE(): i64 { return bswap<i64>(read_I64_LE()); }`);
  lines.push(`@inline function read_F32_BE(): f32 { return reinterpret<f32>(bswap<u32>(read_U32_LE())); }`);
  lines.push(`@inline function read_F64_BE(): f64 { return reinterpret<f64>(bswap<u64>(read_U64_LE())); }`);
  lines.push(``);
  lines.push(
    `@inline function write_U8_LE(v: u8): void { ensureOut(1); store<u8>(outBuf.dataStart + outPos, v); outPos += 1; }`,
  );
  lines.push(
    `@inline function write_I8_LE(v: i8): void { ensureOut(1); store<i8>(outBuf.dataStart + outPos, v); outPos += 1; }`,
  );
  lines.push(
    `@inline function write_U16_LE(v: u16): void { ensureOut(2); store<u16>(outBuf.dataStart + outPos, v); outPos += 2; }`,
  );
  lines.push(
    `@inline function write_I16_LE(v: i16): void { ensureOut(2); store<i16>(outBuf.dataStart + outPos, v); outPos += 2; }`,
  );
  lines.push(
    `@inline function write_U32_LE(v: u32): void { ensureOut(4); store<u32>(outBuf.dataStart + outPos, v); outPos += 4; }`,
  );
  lines.push(
    `@inline function write_I32_LE(v: i32): void { ensureOut(4); store<i32>(outBuf.dataStart + outPos, v); outPos += 4; }`,
  );
  lines.push(
    `@inline function write_U64_LE(v: u64): void { ensureOut(8); store<u64>(outBuf.dataStart + outPos, v); outPos += 8; }`,
  );
  lines.push(
    `@inline function write_I64_LE(v: i64): void { ensureOut(8); store<i64>(outBuf.dataStart + outPos, v); outPos += 8; }`,
  );
  lines.push(
    `@inline function write_F32_LE(v: f32): void { ensureOut(4); store<f32>(outBuf.dataStart + outPos, v); outPos += 4; }`,
  );
  lines.push(
    `@inline function write_F64_LE(v: f64): void { ensureOut(8); store<f64>(outBuf.dataStart + outPos, v); outPos += 8; }`,
  );
  lines.push(`@inline function write_U8_BE(v: u8): void { write_U8_LE(v); }`);
  lines.push(`@inline function write_I8_BE(v: i8): void { write_I8_LE(v); }`);
  lines.push(`@inline function write_U16_BE(v: u16): void { write_U16_LE(bswap<u16>(v)); }`);
  lines.push(`@inline function write_I16_BE(v: i16): void { write_I16_LE(bswap<i16>(v)); }`);
  lines.push(`@inline function write_U32_BE(v: u32): void { write_U32_LE(bswap<u32>(v)); }`);
  lines.push(`@inline function write_I32_BE(v: i32): void { write_I32_LE(bswap<i32>(v)); }`);
  lines.push(`@inline function write_U64_BE(v: u64): void { write_U64_LE(bswap<u64>(v)); }`);
  lines.push(`@inline function write_I64_BE(v: i64): void { write_I64_LE(bswap<i64>(v)); }`);
  lines.push(`@inline function write_F32_BE(v: f32): void { write_U32_LE(bswap<u32>(reinterpret<u32>(v))); }`);
  lines.push(`@inline function write_F64_BE(v: f64): void { write_U64_LE(bswap<u64>(reinterpret<u64>(v))); }`);
  lines.push(``);

  // WASM SIMD (v128 i8x16.swizzle) bulk endian-swap kernels
  lines.push(`@inline function simdSwap16BE(dst: usize, src: usize, count: i32): void {`);
  lines.push(`  let i: i32 = 0;`);
  lines.push(`  const mask = i8x16(1, 0, 3, 2, 5, 4, 7, 6, 9, 8, 11, 10, 13, 12, 15, 14);`);
  lines.push(`  for (; i + 8 <= count; i += 8) {`);
  lines.push(`    const off: usize = usize(i) << 1;`);
  lines.push(`    v128.store(dst + off, v128.swizzle(v128.load(src + off), mask));`);
  lines.push(`  }`);
  lines.push(`  for (; i < count; i++) {`);
  lines.push(`    const off: usize = usize(i) << 1;`);
  lines.push(`    store<u16>(dst + off, bswap<u16>(load<u16>(src + off)));`);
  lines.push(`  }`);
  lines.push(`}`);
  lines.push(`@inline function simdSwap32BE(dst: usize, src: usize, count: i32): void {`);
  lines.push(`  let i: i32 = 0;`);
  lines.push(`  const mask = i8x16(3, 2, 1, 0, 7, 6, 5, 4, 11, 10, 9, 8, 15, 14, 13, 12);`);
  lines.push(`  for (; i + 4 <= count; i += 4) {`);
  lines.push(`    const off: usize = usize(i) << 2;`);
  lines.push(`    v128.store(dst + off, v128.swizzle(v128.load(src + off), mask));`);
  lines.push(`  }`);
  lines.push(`  for (; i < count; i++) {`);
  lines.push(`    const off: usize = usize(i) << 2;`);
  lines.push(`    store<u32>(dst + off, bswap<u32>(load<u32>(src + off)));`);
  lines.push(`  }`);
  lines.push(`}`);
  lines.push(`@inline function simdSwap64BE(dst: usize, src: usize, count: i32): void {`);
  lines.push(`  let i: i32 = 0;`);
  lines.push(`  const mask = i8x16(7, 6, 5, 4, 3, 2, 1, 0, 15, 14, 13, 12, 11, 10, 9, 8);`);
  lines.push(`  for (; i + 2 <= count; i += 2) {`);
  lines.push(`    const off: usize = usize(i) << 3;`);
  lines.push(`    v128.store(dst + off, v128.swizzle(v128.load(src + off), mask));`);
  lines.push(`  }`);
  lines.push(`  for (; i < count; i++) {`);
  lines.push(`    const off: usize = usize(i) << 3;`);
  lines.push(`    store<u64>(dst + off, bswap<u64>(load<u64>(src + off)));`);
  lines.push(`  }`);
  lines.push(`}`);
  lines.push(``);

  // ASCII integer (octal/decimal/hex) helpers
  lines.push(`function read_asciiInt(byteLen: i32, radix: i32): i32 {`);
  lines.push(`  if (inPos + byteLen > inLen) { inErr = -3; return 0; }`);
  lines.push(`  let acc: i32 = 0;`);
  lines.push(`  for (let i: i32 = 0; i < byteLen; i++) {`);
  lines.push(`    const c: u8 = load<u8>(inBuf.dataStart + inPos + i);`);
  lines.push(`    if (c == 0 || c == 32) continue;`);
  lines.push(`    let d: i32 = -1;`);
  lines.push(`    if (c >= 48 && c <= 57) d = i32(c - 48);`);
  lines.push(`    else if (c >= 65 && c <= 70) d = i32(c - 55);`);
  lines.push(`    else if (c >= 97 && c <= 102) d = i32(c - 87);`);
  lines.push(`    if (d >= 0 && d < radix) acc = acc * radix + d;`);
  lines.push(`  }`);
  lines.push(`  inPos += byteLen;`);
  lines.push(`  return acc;`);
  lines.push(`}`);
  lines.push(`function write_asciiInt(val: i32, byteLen: i32, radix: i32): void {`);
  lines.push(`  ensureOut(byteLen);`);
  lines.push(`  let v: i32 = val < 0 ? 0 : val;`);
  lines.push(`  let endIdx: i32 = radix == 8 && byteLen >= 2 ? byteLen - 1 : byteLen;`);
  lines.push(`  if (radix == 8 && byteLen >= 2) store<u8>(outBuf.dataStart + outPos + byteLen - 1, 0);`);
  lines.push(`  for (let i: i32 = endIdx - 1; i >= 0; i--) {`);
  lines.push(`    const d: i32 = v % radix;`);
  lines.push(`    v = v / radix;`);
  lines.push(`    const ch: u8 = d < 10 ? u8(48 + d) : u8(87 + d);`);
  lines.push(`    store<u8>(outBuf.dataStart + outPos + i, ch);`);
  lines.push(`  }`);
  lines.push(`  outPos += byteLen;`);
  lines.push(`}`);
  lines.push(``);

  if (useChecksums) {
    lines.push(`function calcCrc16Modbus(ptr: usize, start: i32, end: i32): u16 {`);
    lines.push(`  let crc: u16 = 0xffff;`);
    lines.push(`  for (let i: i32 = start; i < end; i++) {`);
    lines.push(`    crc ^= u16(load<u8>(ptr + i));`);
    lines.push(`    for (let b: i32 = 0; b < 8; b++) {`);
    lines.push(`      crc = (crc & 1) != 0 ? (crc >> 1) ^ 0xa001 : crc >> 1;`);
    lines.push(`    }`);
    lines.push(`  }`);
    lines.push(`  return crc;`);
    lines.push(`}`);
    lines.push(`function calcCrc32(ptr: usize, start: i32, end: i32): u32 {`);
    lines.push(`  let crc: u32 = 0xffffffff;`);
    lines.push(`  for (let i: i32 = start; i < end; i++) {`);
    lines.push(`    crc ^= u32(load<u8>(ptr + i));`);
    lines.push(`    for (let b: i32 = 0; b < 8; b++) {`);
    lines.push(`      crc = (crc & 1) != 0 ? (crc >> 1) ^ 0xedb88320 : crc >> 1;`);
    lines.push(`    }`);
    lines.push(`  }`);
    lines.push(`  return crc ^ 0xffffffff;`);
    lines.push(`}`);
    lines.push(`function calcAdler32(ptr: usize, start: i32, end: i32): u32 {`);
    lines.push(`  let a: u32 = 1;`);
    lines.push(`  let b: u32 = 0;`);
    lines.push(`  for (let i: i32 = start; i < end; i++) {`);
    lines.push(`    a = (a + u32(load<u8>(ptr + i))) % 65521;`);
    lines.push(`    b = (b + a) % 65521;`);
    lines.push(`  }`);
    lines.push(`  return (b << 16) | a;`);
    lines.push(`}`);
    lines.push(`function calcUstarSum(ptr: usize, start: i32, end: i32): u32 {`);
    lines.push(`  let sum: u32 = 0;`);
    lines.push(`  for (let i: i32 = start; i < end; i++) {`);
    lines.push(`    const rel: i32 = i - start;`);
    lines.push(`    sum += rel >= 148 && rel < 156 ? 32 : u32(load<u8>(ptr + i));`);
    lines.push(`  }`);
    lines.push(`  return sum;`);
    lines.push(`}`);
    lines.push(`function calcSum32(ptr: usize, start: i32, end: i32): u32 {`);
    lines.push(`  let sum: u32 = 0;`);
    lines.push(`  for (let i: i32 = start; i < end; i++) {`);
    lines.push(`    sum += u32(load<u8>(ptr + i));`);
    lines.push(`  }`);
    lines.push(`  return sum;`);
    lines.push(`}`);
    lines.push(``);
  }

  // Header scalar globals (including scalars nested inside when/endian/fortranRecord)
  for (const hs of headerScalars) {
    const t = asTypeForScalar(hs.scalar);
    lines.push(`let hdr_${hs.name}: ${t} = 0;`);
    lines.push(`export function get_${hs.name}(): ${t} { return hdr_${hs.name}; }`);
    lines.push(`export function set_${hs.name}(v: ${t}): void { hdr_${hs.name} = v; }`);
  }
  lines.push(``);

  // SoA Table column storage & exports
  for (const tbl of tables) {
    lines.push(`let tbl_${tbl.name}_count: i32 = 0;`);
    lines.push(`export function get_${tbl.name}_count(): i32 { return tbl_${tbl.name}_count; }`);
    for (const f of tbl.fields) {
      if (f.codec.kind !== "scalar") {
        throw new Error(
          `emitAssemblyScriptCodec: unsupported non-scalar column '${f.name}' (kind '${f.codec.kind}') in soaTable '${tbl.name}'.`,
        );
      }
      const ta = typedArrayCtorForScalar(f.codec.scalar);
      lines.push(`let col_${tbl.name}_${f.name}: ${ta} = new ${ta}(0);`);
      lines.push(
        `export function get_${tbl.name}_${f.name}_ptr(): usize { return col_${tbl.name}_${f.name}.dataStart; }`,
      );
    }
    lines.push(`export function alloc_${tbl.name}(count: i32): void {`);
    lines.push(`  if (count < 0) return;`);
    lines.push(`  tbl_${tbl.name}_count = count;`);
    for (const f of tbl.fields) {
      if (f.codec.kind === "scalar") {
        const ta = typedArrayCtorForScalar(f.codec.scalar);
        lines.push(`  if (col_${tbl.name}_${f.name}.length < count) col_${tbl.name}_${f.name} = new ${ta}(count);`);
      }
    }
    lines.push(`}`);
    lines.push(``);
  }

  // TypedArray bulk storage & exports
  for (const ta of typedArrays) {
    const ctor = typedArrayCtorForScalar(ta.scalar);
    lines.push(`let arr_${ta.name}: ${ctor} = new ${ctor}(0);`);
    lines.push(`let arr_${ta.name}_len: i32 = 0;`);
    lines.push(`export function get_${ta.name}_len(): i32 { return arr_${ta.name}_len; }`);
    lines.push(`export function get_${ta.name}_ptr(): usize { return arr_${ta.name}.dataStart; }`);
    lines.push(`export function alloc_${ta.name}(count: i32): void {`);
    lines.push(`  if (count < 0) return;`);
    lines.push(`  arr_${ta.name}_len = count;`);
    lines.push(`  if (arr_${ta.name}.length < count) arr_${ta.name} = new ${ctor}(count);`);
    lines.push(`}`);
    lines.push(``);
  }

  // Linear-memory SoA B+Tree index storage & exports
  for (const bt of btrees) {
    lines.push(`let btree_${bt.name}_keys: Float64Array = new Float64Array(0);`);
    lines.push(`let btree_${bt.name}_vals: Int32Array = new Int32Array(0);`);
    lines.push(`let btree_${bt.name}_len: i32 = 0;`);
    lines.push(`function build_btree_${bt.name}(): void {`);
    lines.push(`  const n: i32 = tbl_${bt.sourceTable}_count;`);
    lines.push(`  btree_${bt.name}_len = n;`);
    lines.push(`  if (n <= 0) return;`);
    lines.push(`  if (btree_${bt.name}_keys.length < n) {`);
    lines.push(`    btree_${bt.name}_keys = new Float64Array(n);`);
    lines.push(`    btree_${bt.name}_vals = new Int32Array(n);`);
    lines.push(`  }`);
    lines.push(`  for (let i: i32 = 0; i < n; i++) {`);
    lines.push(`    unchecked(btree_${bt.name}_keys[i] = f64(unchecked(col_${bt.sourceTable}_${bt.keyField}[i])));`);
    if (bt.valueField) {
      lines.push(
        `    unchecked(btree_${bt.name}_vals[i] = i32(unchecked(col_${bt.sourceTable}_${bt.valueField}[i])));`,
      );
    } else {
      lines.push(`    unchecked(btree_${bt.name}_vals[i] = i);`);
    }
    lines.push(`  }`);
    lines.push(`  for (let i: i32 = 1; i < n; i++) {`);
    lines.push(`    const k = unchecked(btree_${bt.name}_keys[i]);`);
    lines.push(`    const v = unchecked(btree_${bt.name}_vals[i]);`);
    lines.push(`    let j: i32 = i - 1;`);
    lines.push(`    while (j >= 0 && unchecked(btree_${bt.name}_keys[j]) > k) {`);
    lines.push(`      unchecked(btree_${bt.name}_keys[j + 1] = unchecked(btree_${bt.name}_keys[j]));`);
    lines.push(`      unchecked(btree_${bt.name}_vals[j + 1] = unchecked(btree_${bt.name}_vals[j]));`);
    lines.push(`      j--;`);
    lines.push(`    }`);
    lines.push(`    unchecked(btree_${bt.name}_keys[j + 1] = k);`);
    lines.push(`    unchecked(btree_${bt.name}_vals[j + 1] = v);`);
    lines.push(`  }`);
    lines.push(`}`);
    lines.push(`export function btree_${bt.name}_get(key: f64): i32 {`);
    lines.push(`  let lo: i32 = 0;`);
    lines.push(`  let hi: i32 = btree_${bt.name}_len;`);
    lines.push(`  while (lo < hi) {`);
    lines.push(`    const mid: i32 = (lo + hi) >>> 1;`);
    lines.push(`    if (unchecked(btree_${bt.name}_keys[mid]) < key) lo = mid + 1;`);
    lines.push(`    else hi = mid;`);
    lines.push(`  }`);
    lines.push(`  if (lo < btree_${bt.name}_len && unchecked(btree_${bt.name}_keys[lo]) == key) {`);
    lines.push(`    return unchecked(btree_${bt.name}_vals[lo]);`);
    lines.push(`  }`);
    lines.push(`  return -1;`);
    lines.push(`}`);
    lines.push(``);
  }

  // Linear-memory SoA R-Tree index storage & exports
  for (const rt of rtrees) {
    lines.push(`let rtree_${rt.name}_minX: Float64Array = new Float64Array(0);`);
    lines.push(`let rtree_${rt.name}_minY: Float64Array = new Float64Array(0);`);
    lines.push(`let rtree_${rt.name}_maxX: Float64Array = new Float64Array(0);`);
    lines.push(`let rtree_${rt.name}_maxY: Float64Array = new Float64Array(0);`);
    if (rt.dimensions === 3) {
      lines.push(`let rtree_${rt.name}_minZ: Float64Array = new Float64Array(0);`);
      lines.push(`let rtree_${rt.name}_maxZ: Float64Array = new Float64Array(0);`);
    }
    lines.push(`let rtree_${rt.name}_hits: Int32Array = new Int32Array(0);`);
    lines.push(`let rtree_${rt.name}_len: i32 = 0;`);
    lines.push(`export function get_rtree_${rt.name}_hits_ptr(): usize { return rtree_${rt.name}_hits.dataStart; }`);
    lines.push(`function build_rtree_${rt.name}(): void {`);
    lines.push(`  const n: i32 = tbl_${rt.sourceTable}_count;`);
    lines.push(`  rtree_${rt.name}_len = n;`);
    lines.push(`  if (n <= 0) return;`);
    lines.push(`  if (rtree_${rt.name}_minX.length < n) {`);
    lines.push(`    rtree_${rt.name}_minX = new Float64Array(n);`);
    lines.push(`    rtree_${rt.name}_minY = new Float64Array(n);`);
    lines.push(`    rtree_${rt.name}_maxX = new Float64Array(n);`);
    lines.push(`    rtree_${rt.name}_maxY = new Float64Array(n);`);
    if (rt.dimensions === 3) {
      lines.push(`    rtree_${rt.name}_minZ = new Float64Array(n);`);
      lines.push(`    rtree_${rt.name}_maxZ = new Float64Array(n);`);
    }
    lines.push(`    rtree_${rt.name}_hits = new Int32Array(n);`);
    lines.push(`  }`);
    lines.push(`  for (let i: i32 = 0; i < n; i++) {`);
    lines.push(
      `    unchecked(rtree_${rt.name}_minX[i] = f64(unchecked(col_${rt.sourceTable}_${rt.boundsFields.minX}[i])));`,
    );
    lines.push(
      `    unchecked(rtree_${rt.name}_minY[i] = f64(unchecked(col_${rt.sourceTable}_${rt.boundsFields.minY}[i])));`,
    );
    lines.push(
      `    unchecked(rtree_${rt.name}_maxX[i] = f64(unchecked(col_${rt.sourceTable}_${rt.boundsFields.maxX}[i])));`,
    );
    lines.push(
      `    unchecked(rtree_${rt.name}_maxY[i] = f64(unchecked(col_${rt.sourceTable}_${rt.boundsFields.maxY}[i])));`,
    );
    if (rt.dimensions === 3) {
      const z0Field = rt.boundsFields.minZ ?? rt.boundsFields.minY;
      const z1Field = rt.boundsFields.maxZ ?? rt.boundsFields.maxY;
      lines.push(`    unchecked(rtree_${rt.name}_minZ[i] = f64(unchecked(col_${rt.sourceTable}_${z0Field}[i])));`);
      lines.push(`    unchecked(rtree_${rt.name}_maxZ[i] = f64(unchecked(col_${rt.sourceTable}_${z1Field}[i])));`);
    }
    lines.push(`  }`);
    lines.push(`}`);
    const sigZ = rt.dimensions === 3 ? ", minZ: f64, maxZ: f64" : "";
    lines.push(`export function rtree_${rt.name}_queryBox(minX: f64, minY: f64, maxX: f64, maxY: f64${sigZ}): i32 {`);
    lines.push(`  let count: i32 = 0;`);
    lines.push(`  for (let i: i32 = 0; i < rtree_${rt.name}_len; i++) {`);
    lines.push(`    if (`);
    lines.push(`      unchecked(rtree_${rt.name}_maxX[i]) >= minX && unchecked(rtree_${rt.name}_minX[i]) <= maxX &&`);
    if (rt.dimensions === 3) {
      lines.push(`      unchecked(rtree_${rt.name}_maxY[i]) >= minY && unchecked(rtree_${rt.name}_minY[i]) <= maxY &&`);
      lines.push(`      unchecked(rtree_${rt.name}_maxZ[i]) >= minZ && unchecked(rtree_${rt.name}_minZ[i]) <= maxZ`);
    } else {
      lines.push(`      unchecked(rtree_${rt.name}_maxY[i]) >= minY && unchecked(rtree_${rt.name}_minY[i]) <= maxY`);
    }
    lines.push(`    ) {`);
    lines.push(`      unchecked(rtree_${rt.name}_hits[count++] = i);`);
    lines.push(`    }`);
    lines.push(`  }`);
    lines.push(`  return count;`);
    lines.push(`}`);
    lines.push(``);
  }

  // Decode function (supports magic, scalar, asciiInt, align, endian, when, atOffset, checksum, typedArray, modal, fortranRecord, soaTable, btreeIndex, rtreeIndex)
  const emitDecodeField = (f: BinaryFieldDef, indent: string, endian: Endianness) => {
    const node = f.codec;
    if (node.kind === "magic") {
      for (let i = 0; i < node.expected.byteLength; i++) {
        lines.push(`${indent}if (read_U8_LE() != ${node.expected[i]} || inErr != 0) return inErr != 0 ? inErr : -1;`);
      }
    } else if (node.kind === "scalar") {
      lines.push(`${indent}hdr_${f.name} = ${asReadExpr(node.scalar, node.endian ?? endian)};`);
      lines.push(`${indent}if (inErr != 0) return inErr;`);
    } else if (node.kind === "asciiInt") {
      lines.push(`${indent}hdr_${f.name} = read_asciiInt(${node.byteLength}, ${node.radix});`);
      lines.push(`${indent}if (inErr != 0) return inErr;`);
    } else if (node.kind === "modal") {
      emitDecodeField({ name: f.name, codec: node.inner }, indent, endian);
    } else if (node.kind === "atOffset") {
      lines.push(`${indent}{`);
      lines.push(`${indent}  const savedPos: i32 = inPos;`);
      lines.push(`${indent}  const targetOff: i32 = i32(${asExpr(node.offset)});`);
      lines.push(`${indent}  if (targetOff < 0 || targetOff > inLen) return -3;`);
      lines.push(`${indent}  inPos = targetOff;`);
      emitDecodeField({ name: f.name, codec: node.inner }, indent + "  ", endian);
      lines.push(`${indent}  inPos = savedPos;`);
      lines.push(`${indent}}`);
    } else if (node.kind === "checksum") {
      const csEndian = node.endian ?? endian;
      const calcFn =
        node.algo === "crc16-modbus"
          ? "calcCrc16Modbus"
          : node.algo === "crc32"
            ? "calcCrc32"
            : node.algo === "adler32"
              ? "calcAdler32"
              : node.algo === "ustar-sum"
                ? "calcUstarSum"
                : "calcSum32";
      lines.push(`${indent}{`);
      lines.push(`${indent}  const csStart: i32 = i32(${asExpr(node.range.start)});`);
      lines.push(
        `${indent}  const csEnd: i32 = ${node.range.end !== undefined ? `i32(${asExpr(node.range.end)})` : "inPos"};`,
      );
      if (node.target === "ascii-octal-8") {
        lines.push(`${indent}  const csExpected: u32 = u32(read_asciiInt(8, 8));`);
      } else {
        lines.push(`${indent}  const csExpected: u32 = u32(${asReadExpr(node.target, csEndian)});`);
      }
      lines.push(`${indent}  if (inErr != 0) return inErr;`);
      if (node.verify !== false) {
        lines.push(`${indent}  const csActual: u32 = u32(${calcFn}(inBuf.dataStart, csStart, csEnd));`);
        lines.push(`${indent}  if (csActual != csExpected) return -2;`);
      }
      lines.push(`${indent}}`);
    } else if (node.kind === "typedArray") {
      const taEndian = node.endian ?? endian;
      const es = scalarByteSize(node.scalar);
      lines.push(`${indent}{`);
      lines.push(`${indent}  const n: i32 = i32(${asExpr(node.count)});`);
      lines.push(`${indent}  if (inErr != 0) return inErr;`);
      lines.push(`${indent}  if (n < 0 || i64(n) * ${es} > i64(inLen - inPos)) return -3;`);
      lines.push(`${indent}  alloc_${f.name}(n);`);
      lines.push(`${indent}  if (n > 0) {`);
      if (taEndian === "be" && es === 2) {
        lines.push(`${indent}    simdSwap16BE(arr_${f.name}.dataStart, inBuf.dataStart + inPos, n);`);
      } else if (taEndian === "be" && es === 4) {
        lines.push(`${indent}    simdSwap32BE(arr_${f.name}.dataStart, inBuf.dataStart + inPos, n);`);
      } else if (taEndian === "be" && es === 8) {
        lines.push(`${indent}    simdSwap64BE(arr_${f.name}.dataStart, inBuf.dataStart + inPos, n);`);
      } else {
        lines.push(`${indent}    memory.copy(arr_${f.name}.dataStart, inBuf.dataStart + inPos, n * ${es});`);
      }
      lines.push(`${indent}    inPos += n * ${es};`);
      lines.push(`${indent}  }`);
      lines.push(`${indent}}`);
    } else if (node.kind === "btreeIndex") {
      lines.push(`${indent}build_btree_${node.name}();`);
    } else if (node.kind === "rtreeIndex") {
      lines.push(`${indent}build_rtree_${node.name}();`);
    } else if (node.kind === "align") {
      if (!Number.isInteger(node.alignment) || node.alignment <= 0) {
        throw new RangeError(`emitAssemblyScriptCodec: invalid alignment ${node.alignment} in field '${f.name}'.`);
      }
      lines.push(`${indent}{`);
      lines.push(`${indent}  const rem: i32 = inPos % ${node.alignment};`);
      lines.push(`${indent}  if (rem != 0) {`);
      lines.push(`${indent}    const pad: i32 = ${node.alignment} - rem;`);
      lines.push(`${indent}    if (inPos + pad > inLen) return -3;`);
      lines.push(`${indent}    inPos += pad;`);
      lines.push(`${indent}  }`);
      lines.push(`${indent}}`);
    } else if (node.kind === "endian") {
      emitDecodeField({ name: f.name, codec: node.inner }, indent, node.endian);
    } else if (node.kind === "when") {
      const p = node.predicate;
      const lhs = asExpr(p.field);
      const rhs = typeof p.value === "string" ? JSON.stringify(p.value) : String(p.value);
      lines.push(`${indent}if (${lhs} ${p.op} ${rhs}) {`);
      emitDecodeField({ name: f.name, codec: node.inner }, indent + "  ", endian);
      lines.push(`${indent}}`);
    } else if (node.kind === "sized") {
      lines.push(`${indent}{`);
      lines.push(`${indent}  const sLen: i32 = i32(${asExpr(node.length)});`);
      lines.push(`${indent}  if (sLen < 0 || inPos + sLen > inLen) return -3;`);
      lines.push(`${indent}  const sStart: i32 = inPos;`);
      lines.push(`${indent}  const prevInLen: i32 = inLen;`);
      lines.push(`${indent}  inLen = sStart + sLen;`);
      emitDecodeField({ name: f.name, codec: node.inner }, indent + "  ", endian);
      lines.push(`${indent}  inLen = prevInLen;`);
      lines.push(`${indent}  inPos = sStart + sLen;`);
      lines.push(`${indent}}`);
    } else if (node.kind === "fortranRecord") {
      const mk = node.markerBytes === 8 ? "U64" : "U32";
      lines.push(`${indent}{`);
      lines.push(`${indent}  const fLen = read_${mk}_${endian.toUpperCase()}();`);
      lines.push(`${indent}  if (inErr != 0) return inErr;`);
      lines.push(`${indent}  const recStart: i32 = inPos;`);
      emitDecodeField({ name: f.name, codec: node.inner }, indent + "  ", endian);
      lines.push(`${indent}  if (u64(inPos - recStart) != u64(fLen)) return -2;`);
      lines.push(`${indent}  const fTrail = read_${mk}_${endian.toUpperCase()}();`);
      lines.push(`${indent}  if (inErr != 0) return inErr;`);
      lines.push(`${indent}  if (fTrail != fLen) return -2;`);
      lines.push(`${indent}}`);
    } else if (node.kind === "soaTable") {
      const rowBytes = node.fields.reduce(
        (sum, cf) => sum + (cf.codec.kind === "scalar" ? scalarByteSize(cf.codec.scalar) : 0),
        0,
      );
      const countExpr =
        node.countField !== undefined ? `i32(${asExpr(node.countField)})` : `i32(${asReadExpr("u32", endian)})`;
      lines.push(`${indent}{`);
      lines.push(`${indent}  const n: i32 = ${countExpr};`);
      lines.push(`${indent}  if (inErr != 0) return inErr;`);
      lines.push(`${indent}  if (n < 0 || i64(n) * ${rowBytes} > i64(inLen - inPos)) return -3;`);
      lines.push(`${indent}  alloc_${node.name}(n);`);
      lines.push(`${indent}  for (let r: i32 = 0; r < n; r++) {`);
      for (const cf of node.fields) {
        if (cf.codec.kind === "scalar") {
          lines.push(
            `${indent}    unchecked(col_${node.name}_${cf.name}[r] = ${asReadExpr(cf.codec.scalar, cf.codec.endian ?? endian)});`,
          );
        }
      }
      lines.push(`${indent}  }`);
      lines.push(`${indent}  if (inErr != 0) return inErr;`);
      lines.push(`${indent}}`);
    } else {
      throw new Error(`emitAssemblyScriptCodec: unsupported codec node kind '${node.kind}' in field '${f.name}'.`);
    }
  };

  lines.push(`export function codec_decode(byteLen: i32): i32 {`);
  lines.push(`  if (byteLen < 0 || byteLen > inBuf.length) return -3;`);
  lines.push(`  inPos = 0;`);
  lines.push(`  inLen = byteLen;`);
  lines.push(`  inErr = 0;`);
  for (const f of def.root.fields) {
    emitDecodeField(f, "  ", def.endian);
  }
  lines.push(`  return inErr != 0 ? inErr : inPos;`);
  lines.push(`}`);
  lines.push(``);

  // Encode function (symmetric to decode)
  const emitEncodeField = (f: BinaryFieldDef, indent: string, endian: Endianness) => {
    const node = f.codec;
    if (node.kind === "magic") {
      for (let i = 0; i < node.expected.byteLength; i++) {
        lines.push(`${indent}write_U8_LE(${node.expected[i]});`);
      }
    } else if (node.kind === "scalar") {
      lines.push(`${indent}${asWriteStmt(node.scalar, `hdr_${f.name}`, node.endian ?? endian)}`);
    } else if (node.kind === "asciiInt") {
      lines.push(`${indent}write_asciiInt(i32(hdr_${f.name}), ${node.byteLength}, ${node.radix});`);
    } else if (node.kind === "modal") {
      emitEncodeField({ name: f.name, codec: node.inner }, indent, endian);
    } else if (node.kind === "atOffset") {
      emitEncodeField({ name: f.name, codec: node.inner }, indent, endian);
    } else if (node.kind === "checksum") {
      const csEndian = node.endian ?? endian;
      const calcFn =
        node.algo === "crc16-modbus"
          ? "calcCrc16Modbus"
          : node.algo === "crc32"
            ? "calcCrc32"
            : node.algo === "adler32"
              ? "calcAdler32"
              : node.algo === "ustar-sum"
                ? "calcUstarSum"
                : "calcSum32";
      lines.push(`${indent}{`);
      lines.push(`${indent}  const csStart: i32 = i32(${asExpr(node.range.start)});`);
      lines.push(
        `${indent}  const csEnd: i32 = ${node.range.end !== undefined ? `i32(${asExpr(node.range.end)})` : "outPos"};`,
      );
      lines.push(`${indent}  const csClampedEnd: i32 = csEnd > outPos ? outPos : csEnd;`);
      lines.push(`${indent}  const csVal: u32 = u32(${calcFn}(outBuf.dataStart, csStart, csClampedEnd));`);
      if (node.target === "ascii-octal-8") {
        lines.push(`${indent}  write_asciiInt(i32(csVal), 8, 8);`);
      } else {
        lines.push(`${indent}  ${asWriteStmt(node.target, `${asTypeForScalar(node.target)}(csVal)`, csEndian)}`);
      }
      lines.push(`${indent}}`);
    } else if (node.kind === "typedArray") {
      const taEndian = node.endian ?? endian;
      const es = scalarByteSize(node.scalar);
      lines.push(`${indent}if (arr_${f.name}_len > 0) {`);
      lines.push(`${indent}  const byteLen: i32 = arr_${f.name}_len * ${es};`);
      lines.push(`${indent}  ensureOut(byteLen);`);
      if (taEndian === "be" && es === 2) {
        lines.push(`${indent}  simdSwap16BE(outBuf.dataStart + outPos, arr_${f.name}.dataStart, arr_${f.name}_len);`);
      } else if (taEndian === "be" && es === 4) {
        lines.push(`${indent}  simdSwap32BE(outBuf.dataStart + outPos, arr_${f.name}.dataStart, arr_${f.name}_len);`);
      } else if (taEndian === "be" && es === 8) {
        lines.push(`${indent}  simdSwap64BE(outBuf.dataStart + outPos, arr_${f.name}.dataStart, arr_${f.name}_len);`);
      } else {
        lines.push(`${indent}  memory.copy(outBuf.dataStart + outPos, arr_${f.name}.dataStart, byteLen);`);
      }
      lines.push(`${indent}  outPos += byteLen;`);
      lines.push(`${indent}}`);
    } else if (node.kind === "btreeIndex" || node.kind === "rtreeIndex") {
      // Derived linear-memory index; built on decode, nothing serialized on encode
    } else if (node.kind === "align") {
      lines.push(`${indent}{`);
      lines.push(`${indent}  const rem: i32 = outPos % ${node.alignment};`);
      lines.push(`${indent}  if (rem != 0) {`);
      lines.push(`${indent}    const pad: i32 = ${node.alignment} - rem;`);
      lines.push(`${indent}    ensureOut(pad);`);
      lines.push(`${indent}    memory.fill(outBuf.dataStart + outPos, 0, pad);`);
      lines.push(`${indent}    outPos += pad;`);
      lines.push(`${indent}  }`);
      lines.push(`${indent}}`);
    } else if (node.kind === "endian") {
      emitEncodeField({ name: f.name, codec: node.inner }, indent, node.endian);
    } else if (node.kind === "when") {
      const p = node.predicate;
      const lhs = asExpr(p.field);
      const rhs = typeof p.value === "string" ? JSON.stringify(p.value) : String(p.value);
      lines.push(`${indent}if (${lhs} ${p.op} ${rhs}) {`);
      emitEncodeField({ name: f.name, codec: node.inner }, indent + "  ", endian);
      lines.push(`${indent}}`);
    } else if (node.kind === "sized") {
      lines.push(`${indent}{`);
      lines.push(`${indent}  const sLen: i32 = i32(${asExpr(node.length)});`);
      lines.push(`${indent}  const sStart: i32 = outPos;`);
      emitEncodeField({ name: f.name, codec: node.inner }, indent + "  ", endian);
      lines.push(`${indent}  const written: i32 = outPos - sStart;`);
      lines.push(`${indent}  if (written < sLen) {`);
      lines.push(`${indent}    const pad: i32 = sLen - written;`);
      lines.push(`${indent}    ensureOut(pad);`);
      lines.push(`${indent}    memory.fill(outBuf.dataStart + outPos, 0, pad);`);
      lines.push(`${indent}    outPos += pad;`);
      lines.push(`${indent}  }`);
      lines.push(`${indent}}`);
    } else if (node.kind === "fortranRecord") {
      const mk = node.markerBytes === 8 ? "u64" : "u32";
      const patchedVal = endian === "be" ? `bswap<${mk}>(${mk}(payloadLen))` : `${mk}(payloadLen)`;
      lines.push(`${indent}{`);
      lines.push(`${indent}  const startPos: i32 = outPos;`);
      lines.push(`${indent}  ${asWriteStmt(mk, "0", endian)}`);
      lines.push(`${indent}  const payloadStart: i32 = outPos;`);
      emitEncodeField({ name: f.name, codec: node.inner }, indent + "  ", endian);
      lines.push(`${indent}  const payloadLen: i32 = outPos - payloadStart;`);
      lines.push(`${indent}  store<${mk}>(outBuf.dataStart + startPos, ${patchedVal});`);
      lines.push(`${indent}  ${asWriteStmt(mk, `${mk}(payloadLen)`, endian)}`);
      lines.push(`${indent}}`);
    } else if (node.kind === "soaTable") {
      const rowBytes = node.fields.reduce(
        (sum, cf) => sum + (cf.codec.kind === "scalar" ? scalarByteSize(cf.codec.scalar) : 0),
        0,
      );
      if (node.countField === undefined) {
        lines.push(`${indent}${asWriteStmt("u32", `u32(tbl_${node.name}_count)`, endian)}`);
      }
      lines.push(`${indent}if (tbl_${node.name}_count > 0) {`);
      lines.push(`${indent}  ensureOut(tbl_${node.name}_count * ${rowBytes});`);
      lines.push(`${indent}  let dst: usize = outBuf.dataStart + outPos;`);
      lines.push(`${indent}  for (let r: i32 = 0; r < tbl_${node.name}_count; r++) {`);
      let fieldOff = 0;
      for (const cf of node.fields) {
        if (cf.codec.kind === "scalar") {
          const sk = cf.codec.scalar;
          const sz = scalarByteSize(sk);
          const colEnd = cf.codec.endian ?? endian;
          const valExpr = `unchecked(col_${node.name}_${cf.name}[r])`;
          if (colEnd === "be" && sz > 1) {
            if (sk === "f32") {
              lines.push(`${indent}    store<u32>(dst + ${fieldOff}, bswap<u32>(reinterpret<u32>(${valExpr})));`);
            } else if (sk === "f64") {
              lines.push(`${indent}    store<u64>(dst + ${fieldOff}, bswap<u64>(reinterpret<u64>(${valExpr})));`);
            } else {
              lines.push(`${indent}    store<${sk}>(dst + ${fieldOff}, bswap<${sk}>(${valExpr}));`);
            }
          } else {
            lines.push(`${indent}    store<${sk}>(dst + ${fieldOff}, ${valExpr});`);
          }
          fieldOff += sz;
        }
      }
      lines.push(`${indent}    dst += ${rowBytes};`);
      lines.push(`${indent}  }`);
      lines.push(`${indent}  outPos += tbl_${node.name}_count * ${rowBytes};`);
      lines.push(`${indent}}`);
    } else {
      throw new Error(`emitAssemblyScriptCodec: unsupported codec node kind '${node.kind}' in field '${f.name}'.`);
    }
  };

  lines.push(`export function codec_encode(): i32 {`);
  lines.push(`  outPos = 0;`);
  // Auto-sync root scalar countField headers from allocated SoA table row counts
  const headerScalarMap = new Map(headerScalars.map((hs) => [hs.name, hs.scalar]));
  for (const tbl of tables) {
    if (typeof tbl.countField === "string" && headerScalarMap.has(tbl.countField)) {
      const t = asTypeForScalar(headerScalarMap.get(tbl.countField)!);
      lines.push(`  hdr_${tbl.countField} = ${t}(tbl_${tbl.name}_count);`);
    }
  }
  for (const f of def.root.fields) {
    emitEncodeField(f, "  ", def.endian);
  }
  lines.push(`  return outPos;`);
  lines.push(`}`);
  lines.push(``);

  // Resumable linear-memory streaming carryover buffer
  lines.push(`let streamBuf: Uint8Array = new Uint8Array(65536);`);
  lines.push(`let streamLen: i32 = 0;`);
  lines.push(`let streamChunkBuf: Uint8Array = new Uint8Array(0);`);
  lines.push(`let streamFramesEmitted: i32 = 0;`);
  lines.push(``);
  lines.push(`export function codec_streamInit(): void { streamLen = 0; streamFramesEmitted = 0; }`);
  lines.push(`export function codec_streamGetBufferedBytes(): i32 { return streamLen; }`);
  lines.push(`export function codec_streamGetFramesEmitted(): i32 { return streamFramesEmitted; }`);
  lines.push(`export function codec_streamAllocChunk(byteLen: i32): usize {`);
  lines.push(`  if (byteLen < 0) return 0;`);
  lines.push(`  if (streamChunkBuf.length < byteLen) streamChunkBuf = new Uint8Array(byteLen);`);
  lines.push(`  return streamChunkBuf.dataStart;`);
  lines.push(`}`);
  lines.push(`export function codec_streamFeed(chunkLen: i32): i32 {`);
  lines.push(`  if (chunkLen <= 0) return streamLen;`);
  lines.push(`  const needed: i32 = streamLen + chunkLen;`);
  lines.push(`  if (needed > streamBuf.length) {`);
  lines.push(`    let cap: i32 = streamBuf.length > 0 ? streamBuf.length : 65536;`);
  lines.push(`    while (cap < needed && cap < 0x40000000) cap <<= 1;`);
  lines.push(`    if (cap < needed) cap = needed;`);
  lines.push(`    const next = new Uint8Array(cap);`);
  lines.push(`    memory.copy(next.dataStart, streamBuf.dataStart, streamLen);`);
  lines.push(`    streamBuf = next;`);
  lines.push(`  }`);
  lines.push(`  memory.copy(streamBuf.dataStart + streamLen, streamChunkBuf.dataStart, chunkLen);`);
  lines.push(`  streamLen += chunkLen;`);
  lines.push(`  return streamLen;`);
  lines.push(`}`);
  lines.push(`export function codec_streamFlush(): i32 {`);
  lines.push(`  const ptr = codec_allocInput(streamLen);`);
  lines.push(`  memory.copy(ptr, streamBuf.dataStart, streamLen);`);
  lines.push(`  const res = codec_decode(streamLen);`);
  lines.push(`  streamLen = 0;`);
  lines.push(`  return res;`);
  lines.push(`}`);
  lines.push(``);

  // Static header & stride metadata for O(1) seeking
  const staticHeader = split ? staticByteSize({ kind: "struct", fields: split.headerFields }) : null;
  const staticStride = split ? staticByteSize(split.itemCodec) : null;
  lines.push(`export function codec_getStreamHeaderBytes(): i32 { return ${staticHeader ?? -1}; }`);
  lines.push(`export function codec_getStreamRecordStride(): i32 { return ${staticStride ?? -1}; }`);
  lines.push(``);

  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// TypeScript Zero-Copy SoA Bindings Codegen
// ---------------------------------------------------------------------------

function tsTypeForNode(node: BinaryCodecNode): string {
  switch (node.kind) {
    case "scalar":
      return node.scalar === "u64" || node.scalar === "i64" ? "bigint" : "number";
    case "varint":
    case "asciiInt":
    case "checksum":
      return "number";
    case "fixedStr":
    case "lenPrefixedStr":
    case "cstr":
    case "magic":
      return "string";
    case "bytes":
      return "Uint8Array";
    case "typedArray":
      return typedArrayCtorForScalar(node.scalar);
    case "deltaArray":
      return node.element === "f32" || node.element === "f64" ? "Float64Array" : "Int32Array";
    case "bitfield":
      return `{ ${node.fields.map((f) => `${f.name}: number`).join("; ")} }`;
    case "endian":
    case "fortranRecord":
    case "sized":
    case "atOffset":
    case "compressed":
    case "base64":
    case "modal":
      return tsTypeForNode(node.inner);
    case "when":
      return `${tsTypeForNode(node.inner)} | undefined`;
    case "repeat":
    case "repeatUntilEof":
    case "repeatUntil":
      return `Array<${tsTypeForNode(node.item)}>`;
    case "struct":
      return `{ ${node.fields.map((f) => `${f.name}: ${tsTypeForNode(f.codec)}`).join("; ")} }`;
    case "soaTable": {
      const cols = node.fields
        .map((f) =>
          f.codec.kind === "scalar"
            ? `${f.name}: ${typedArrayCtorForScalar(f.codec.scalar)}`
            : `${f.name}: Array<${tsTypeForNode(f.codec)}>`,
        )
        .join("; ");
      return `{ count: number; ${cols} }`;
    }
    case "switchOn": {
      const branches = Object.values(node.cases).map(tsTypeForNode);
      if (node.defaultCase) branches.push(tsTypeForNode(node.defaultCase));
      else branches.push("undefined");
      return Array.from(new Set(branches)).join(" | ");
    }
    case "tlv": {
      const tagT =
        typeof node.tagCodec === "string"
          ? node.tagCodec === "u64" || node.tagCodec === "i64"
            ? "bigint"
            : "number"
          : "string";
      const valBranches = Object.values(node.cases).map(tsTypeForNode);
      if (node.defaultCase) valBranches.push(tsTypeForNode(node.defaultCase));
      else valBranches.push("Uint8Array");
      return `{ tag: ${tagT}; value: ${Array.from(new Set(valBranches)).join(" | ")} }`;
    }
    case "btreeIndex":
      return `LinearBTreeIndex<${node.keyType === "str" ? "string" : "number"}>`;
    case "rtreeIndex":
      return "LinearRTreeIndex";
    case "align":
      return "void";
  }
}

/**
 * Emits strongly typed TypeScript interfaces and zero-copy WASM linear-memory
 * SoA view helpers for a `BinaryCodecDefinition`.
 */
export function emitTypeScriptCodecBindings(def: BinaryCodecDefinition): string {
  const pascal = def.name.replace(/(^|[_-])([a-z])/g, (_, __, c: string) => c.toUpperCase());
  const tables = collectSoaTables(def.root);
  const typedArrays = collectTypedArrays(def.root);
  const { btrees, rtrees } = collectIndexes(def.root);
  const scalarHeaders = collectHeaderScalars(def.root.fields);
  const lines: string[] = [];

  lines.push(`// AUTO-GENERATED by @modelscript/dsl codec-emitter — DO NOT EDIT`);
  lines.push(`// Codec: ${def.name}`);
  lines.push(``);
  lines.push(`export interface ${pascal}Data {`);
  for (const f of def.root.fields) {
    if (f.codec.kind === "align") continue;
    lines.push(`  ${f.name}: ${tsTypeForNode(f.codec)};`);
  }
  lines.push(`}`);
  lines.push(``);

  for (const tbl of tables) {
    const tPascal = tbl.name.replace(/(^|[_-])([a-z])/g, (_, __, c: string) => c.toUpperCase());
    lines.push(`export interface ${pascal}${tPascal}SoaView {`);
    lines.push(`  readonly count: number;`);
    for (const f of tbl.fields) {
      if (f.codec.kind === "scalar") {
        lines.push(`  readonly ${f.name}: ${typedArrayCtorForScalar(f.codec.scalar)};`);
      }
    }
    lines.push(`}`);
    lines.push(``);
  }

  lines.push(`export interface ${pascal}WasmExports {`);
  lines.push(`  readonly memory: WebAssembly.Memory;`);
  lines.push(`  codec_allocInput(byteLen: number): number;`);
  lines.push(`  codec_decode(byteLen: number): number;`);
  lines.push(`  codec_encode(): number;`);
  lines.push(`  codec_getOutputPtr(): number;`);
  lines.push(`  codec_getOutputLen(): number;`);
  lines.push(`  codec_streamInit(): void;`);
  lines.push(`  codec_streamGetBufferedBytes(): number;`);
  lines.push(`  codec_streamGetFramesEmitted(): number;`);
  lines.push(`  codec_streamAllocChunk(byteLen: number): number;`);
  lines.push(`  codec_streamFeed(chunkLen: number): number;`);
  lines.push(`  codec_streamFlush(): number;`);
  lines.push(`  codec_getStreamHeaderBytes(): number;`);
  lines.push(`  codec_getStreamRecordStride(): number;`);
  for (const hs of scalarHeaders) {
    const tsT = hs.scalar === "u64" || hs.scalar === "i64" ? "bigint" : "number";
    lines.push(`  get_${hs.name}(): ${tsT};`);
    lines.push(`  set_${hs.name}(v: ${tsT}): void;`);
  }
  for (const tbl of tables) {
    lines.push(`  get_${tbl.name}_count(): number;`);
    lines.push(`  alloc_${tbl.name}(count: number): void;`);
    for (const f of tbl.fields) {
      if (f.codec.kind === "scalar") {
        lines.push(`  get_${tbl.name}_${f.name}_ptr(): number;`);
      }
    }
  }
  for (const ta of typedArrays) {
    lines.push(`  get_${ta.name}_len(): number;`);
    lines.push(`  get_${ta.name}_ptr(): number;`);
    lines.push(`  alloc_${ta.name}(count: number): void;`);
  }
  for (const bt of btrees) {
    lines.push(`  btree_${bt.name}_get(key: number): number;`);
  }
  for (const rt of rtrees) {
    const sigZ = rt.dimensions === 3 ? ", minZ: number, maxZ: number" : "";
    lines.push(`  rtree_${rt.name}_queryBox(minX: number, minY: number, maxX: number, maxY: number${sigZ}): number;`);
    lines.push(`  get_rtree_${rt.name}_hits_ptr(): number;`);
  }
  lines.push(`}`);
  lines.push(``);

  // Zero-copy view factory over wasmMemory.buffer
  lines.push(`export function create${pascal}WasmView(exports: ${pascal}WasmExports) {`);
  lines.push(`  return {`);
  lines.push(`    decode(bytes: Uint8Array): number {`);
  lines.push(`      const ptr = exports.codec_allocInput(bytes.byteLength);`);
  lines.push(`      new Uint8Array(exports.memory.buffer, ptr, bytes.byteLength).set(bytes);`);
  lines.push(`      return exports.codec_decode(bytes.byteLength);`);
  lines.push(`    },`);
  lines.push(`    encode(): Uint8Array {`);
  lines.push(`      const len = exports.codec_encode();`);
  lines.push(`      const ptr = exports.codec_getOutputPtr();`);
  lines.push(`      return new Uint8Array(exports.memory.buffer, ptr, len).slice();`);
  lines.push(`    },`);
  lines.push(`    async decodeStream(chunks: Iterable<Uint8Array> | AsyncIterable<Uint8Array>): Promise<number> {`);
  lines.push(`      exports.codec_streamInit();`);
  lines.push(`      for await (const chunk of chunks as AsyncIterable<Uint8Array>) {`);
  lines.push(`        if (chunk.byteLength === 0) continue;`);
  lines.push(`        const ptr = exports.codec_streamAllocChunk(chunk.byteLength);`);
  lines.push(`        new Uint8Array(exports.memory.buffer, ptr, chunk.byteLength).set(chunk);`);
  lines.push(`        exports.codec_streamFeed(chunk.byteLength);`);
  lines.push(`      }`);
  lines.push(`      return exports.codec_streamFlush();`);
  lines.push(`    },`);
  for (const hs of scalarHeaders) {
    const tsT = hs.scalar === "u64" || hs.scalar === "i64" ? "bigint" : "number";
    lines.push(`    get ${hs.name}(): ${tsT} { return exports.get_${hs.name}(); },`);
    lines.push(`    set ${hs.name}(v: ${tsT}) { exports.set_${hs.name}(v); },`);
  }
  for (const tbl of tables) {
    const tPascal = tbl.name.replace(/(^|[_-])([a-z])/g, (_, __, c: string) => c.toUpperCase());
    lines.push(`    alloc_${tbl.name}(count: number): void { exports.alloc_${tbl.name}(count); },`);
    lines.push(`    get ${tbl.name}(): ${pascal}${tPascal}SoaView {`);
    lines.push(`      const count = exports.get_${tbl.name}_count();`);
    lines.push(`      const buf = exports.memory.buffer;`);
    lines.push(`      return {`);
    lines.push(`        count,`);
    for (const f of tbl.fields) {
      if (f.codec.kind === "scalar") {
        const ta = typedArrayCtorForScalar(f.codec.scalar);
        lines.push(`        ${f.name}: new ${ta}(buf, exports.get_${tbl.name}_${f.name}_ptr(), count),`);
      }
    }
    lines.push(`      };`);
    lines.push(`    },`);
  }
  for (const ta of typedArrays) {
    const ctor = typedArrayCtorForScalar(ta.scalar);
    lines.push(`    alloc_${ta.name}(count: number): void { exports.alloc_${ta.name}(count); },`);
    lines.push(`    get ${ta.name}(): ${ctor} {`);
    lines.push(`      const len = exports.get_${ta.name}_len();`);
    lines.push(`      return new ${ctor}(exports.memory.buffer, exports.get_${ta.name}_ptr(), len);`);
    lines.push(`    },`);
  }
  for (const bt of btrees) {
    lines.push(`    getBtree_${bt.name}(key: number): number { return exports.btree_${bt.name}_get(key); },`);
  }
  for (const rt of rtrees) {
    const sigZ = rt.dimensions === 3 ? ", minZ: number, maxZ: number" : "";
    const callZ = rt.dimensions === 3 ? ", minZ, maxZ" : "";
    lines.push(
      `    queryRtree_${rt.name}(minX: number, minY: number, maxX: number, maxY: number${sigZ}): Int32Array {`,
    );
    lines.push(`      const n = exports.rtree_${rt.name}_queryBox(minX, minY, maxX, maxY${callZ});`);
    lines.push(`      return new Int32Array(exports.memory.buffer, exports.get_rtree_${rt.name}_hits_ptr(), n);`);
    lines.push(`    },`);
  }
  lines.push(`  };`);
  lines.push(`}`);
  lines.push(``);

  return lines.join("\n");
}
