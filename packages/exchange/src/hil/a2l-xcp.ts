// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ASAM MCD-2 MC (A2L) Parser & ASAM MCD-1 XCP 1.x Real-Time Automotive HIL Protocol.
 *
 * Supports parsing PROJECT / MODULE / MEASUREMENT / CHARACTERISTIC / COMPU_METHOD
 * blocks, physical<->raw linear and rational conversion (`rawToPhys` / `physToRaw`),
 * XCP 1.x CTO/DTO binary codecs, an `InMemoryXcpEcuTransport`, and `XcpHilParticipant`.
 */

import type { CosimValue } from "../cosim/coupling.js";
import type { ParticipantMetadata, ParticipantVariable } from "../cosim/mqtt/protocol.js";
import type { CoSimParticipant } from "../cosim/participant.js";

export type A2lDataType =
  "UBYTE" | "SBYTE" | "UWORD" | "SWORD" | "ULONG" | "SLONG" | "A_UINT64" | "A_INT64" | "FLOAT32_IEEE" | "FLOAT64_IEEE";

export type A2lConversionType = "IDENTICAL" | "LINEAR" | "RAT_FUNC" | "FORM" | "TAB_INTP" | "TAB_NOINTP" | "TAB_VERB";

export interface A2lCompuMethod {
  readonly name: string;
  readonly description: string;
  readonly conversionType: A2lConversionType;
  readonly format: string;
  readonly unit: string;
  /** ASAM MCD-2 MC RAT_FUNC coefficients [a, b, c, d, e, f]: INT = (a*X^2 + b*X + c) / (d*X^2 + e*X + f) */
  readonly coeffs?: readonly [number, number, number, number, number, number] | undefined;
  /** ASAM MCD-2 MC COEFFS_LINEAR [a, b]: PHYS = a * INT + b */
  readonly coeffsLinear?: readonly [number, number] | undefined;
}

export interface A2lMeasurement {
  readonly name: string;
  readonly description: string;
  readonly dataType: A2lDataType;
  readonly compuMethod: string;
  readonly resolution: number;
  readonly accuracy: number;
  readonly lowerLimit: number;
  readonly upperLimit: number;
  readonly ecuAddress: number;
}

export interface A2lCharacteristic {
  readonly name: string;
  readonly description: string;
  readonly type: string;
  readonly address: number;
  readonly deposit: string;
  readonly maxDiff: number;
  readonly compuMethod: string;
  readonly lowerLimit: number;
  readonly upperLimit: number;
  readonly dataType?: A2lDataType | undefined;
}

export interface A2lModule {
  readonly name: string;
  readonly comment: string;
  readonly measurements: readonly A2lMeasurement[];
  readonly characteristics: readonly A2lCharacteristic[];
  readonly compuMethods: readonly A2lCompuMethod[];
}

export interface A2lDocument {
  readonly projectName: string;
  readonly projectComment: string;
  readonly modules: readonly A2lModule[];
  readonly measurements: readonly A2lMeasurement[];
  readonly characteristics: readonly A2lCharacteristic[];
  readonly compuMethods: readonly A2lCompuMethod[];
}

interface A2lToken {
  readonly value: string;
  readonly quoted: boolean;
}

function tokenizeA2l(source: string): A2lToken[] {
  const tokens: A2lToken[] = [];
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (ch === '"') {
      i++;
      let str = "";
      while (i < n) {
        const c = source[i]!;
        if (c === "\\" && i + 1 < n) {
          str += source[i + 1]!;
          i += 2;
          continue;
        }
        if (c === '"') {
          i++;
          break;
        }
        str += c;
        i++;
      }
      tokens.push({ value: str, quoted: true });
      continue;
    }

    let word = "";
    while (i < n) {
      const c = source[i]!;
      if (
        c === " " ||
        c === "\t" ||
        c === "\r" ||
        c === "\n" ||
        c === '"' ||
        (c === "/" && (source[i + 1] === "*" || source[i + 1] === "/"))
      ) {
        break;
      }
      word += c;
      i++;
    }
    if (word.length > 0) {
      tokens.push({ value: word, quoted: false });
    }
  }

  return tokens;
}

function parseA2lNumber(tok: string | undefined, fallback = 0): number {
  if (!tok) return fallback;
  if (tok.startsWith("0x") || tok.startsWith("0X")) {
    const v = Number.parseInt(tok.slice(2), 16);
    return Number.isFinite(v) ? v : fallback;
  }
  const v = Number(tok);
  return Number.isFinite(v) ? v : fallback;
}

function inferDataTypeFromDeposit(deposit: string): A2lDataType {
  const upper = deposit.toUpperCase();
  if (upper.includes("FLOAT64") || upper.includes("F64")) return "FLOAT64_IEEE";
  if (upper.includes("FLOAT32") || upper.includes("F32") || upper.includes("FLOAT")) return "FLOAT32_IEEE";
  if (upper.includes("SLONG") || upper.includes("S32")) return "SLONG";
  if (upper.includes("ULONG") || upper.includes("U32")) return "ULONG";
  if (upper.includes("SWORD") || upper.includes("S16")) return "SWORD";
  if (upper.includes("UWORD") || upper.includes("U16")) return "UWORD";
  if (upper.includes("SBYTE") || upper.includes("S8")) return "SBYTE";
  if (upper.includes("UBYTE") || upper.includes("U8")) return "UBYTE";
  return "UWORD";
}

function findMatchingEnd(tokens: readonly A2lToken[], startIdx: number, keyword: string): number {
  let depth = 1;
  let i = startIdx;
  while (i < tokens.length) {
    const cur = tokens[i]!;
    if (!cur.quoted && cur.value === "/begin" && tokens[i + 1]?.value === keyword) {
      depth++;
      i += 2;
      continue;
    }
    if (!cur.quoted && cur.value === "/end" && tokens[i + 1]?.value === keyword) {
      depth--;
      if (depth === 0) return i;
      i += 2;
      continue;
    }
    i++;
  }
  return tokens.length;
}

/**
 * Parse an ASAM MCD-2 MC (`.a2l`) source string into an `A2lDocument`.
 */
export function parseA2l(source: string): A2lDocument {
  const tokens = tokenizeA2l(source);
  let projectName = "DefaultProject";
  let projectComment = "";
  const modules: A2lModule[] = [];

  const parseModuleBlock = (startIdx: number, endIdx: number): A2lModule => {
    const name = tokens[startIdx]?.value ?? "DefaultModule";
    const comment = tokens[startIdx + 1]?.quoted ? tokens[startIdx + 1]!.value : "";
    const measurements: A2lMeasurement[] = [];
    const characteristics: A2lCharacteristic[] = [];
    const compuMethods: A2lCompuMethod[] = [];

    let i = startIdx + (tokens[startIdx + 1]?.quoted ? 2 : 1);
    while (i < endIdx) {
      const tok = tokens[i]!;
      if (!tok.quoted && tok.value === "/begin") {
        const blockKind = tokens[i + 1]?.value ?? "";
        const blockEnd = findMatchingEnd(tokens, i + 2, blockKind);
        const bodyStart = i + 2;

        if (blockKind === "MEASUREMENT") {
          const mName = tokens[bodyStart]?.value ?? "";
          const mDesc = tokens[bodyStart + 1]?.value ?? "";
          const mType = (tokens[bodyStart + 2]?.value ?? "UWORD") as A2lDataType;
          const mCompu = tokens[bodyStart + 3]?.value ?? "NO_COMPU_METHOD";
          const resolution = parseA2lNumber(tokens[bodyStart + 4]?.value, 1);
          const accuracy = parseA2lNumber(tokens[bodyStart + 5]?.value, 0);
          const lowerLimit = parseA2lNumber(tokens[bodyStart + 6]?.value, 0);
          const upperLimit = parseA2lNumber(tokens[bodyStart + 7]?.value, 0);

          let ecuAddress = 0;
          for (let j = bodyStart + 8; j < blockEnd; j++) {
            if (!tokens[j]!.quoted && tokens[j]!.value === "ECU_ADDRESS" && j + 1 < blockEnd) {
              ecuAddress = parseA2lNumber(tokens[j + 1]!.value, 0);
              break;
            }
          }

          measurements.push({
            name: mName,
            description: mDesc,
            dataType: mType,
            compuMethod: mCompu,
            resolution,
            accuracy,
            lowerLimit,
            upperLimit,
            ecuAddress,
          });
        } else if (blockKind === "CHARACTERISTIC") {
          const cName = tokens[bodyStart]?.value ?? "";
          const cDesc = tokens[bodyStart + 1]?.value ?? "";
          const cType = tokens[bodyStart + 2]?.value ?? "VALUE";
          const address = parseA2lNumber(tokens[bodyStart + 3]?.value, 0);
          const deposit = tokens[bodyStart + 4]?.value ?? "Scalar_UWORD";
          const maxDiff = parseA2lNumber(tokens[bodyStart + 5]?.value, 0);
          const cCompu = tokens[bodyStart + 6]?.value ?? "NO_COMPU_METHOD";
          const lowerLimit = parseA2lNumber(tokens[bodyStart + 7]?.value, 0);
          const upperLimit = parseA2lNumber(tokens[bodyStart + 8]?.value, 0);

          characteristics.push({
            name: cName,
            description: cDesc,
            type: cType,
            address,
            deposit,
            maxDiff,
            compuMethod: cCompu,
            lowerLimit,
            upperLimit,
            dataType: inferDataTypeFromDeposit(deposit),
          });
        } else if (blockKind === "COMPU_METHOD") {
          const cmName = tokens[bodyStart]?.value ?? "";
          const cmDesc = tokens[bodyStart + 1]?.value ?? "";
          const conversionType = (tokens[bodyStart + 2]?.value ?? "IDENTICAL") as A2lConversionType;
          const format = tokens[bodyStart + 3]?.value ?? "%8.3";
          const unit = tokens[bodyStart + 4]?.value ?? "";

          let coeffs: readonly [number, number, number, number, number, number] | undefined;
          let coeffsLinear: readonly [number, number] | undefined;

          for (let j = bodyStart + 5; j < blockEnd; j++) {
            const kw = tokens[j]!;
            if (!kw.quoted && kw.value === "COEFFS" && j + 6 < blockEnd) {
              coeffs = [
                parseA2lNumber(tokens[j + 1]!.value, 0),
                parseA2lNumber(tokens[j + 2]!.value, 1),
                parseA2lNumber(tokens[j + 3]!.value, 0),
                parseA2lNumber(tokens[j + 4]!.value, 0),
                parseA2lNumber(tokens[j + 5]!.value, 0),
                parseA2lNumber(tokens[j + 6]!.value, 1),
              ];
              break;
            }
            if (!kw.quoted && kw.value === "COEFFS_LINEAR" && j + 2 < blockEnd) {
              coeffsLinear = [parseA2lNumber(tokens[j + 1]!.value, 1), parseA2lNumber(tokens[j + 2]!.value, 0)];
              break;
            }
          }

          compuMethods.push({
            name: cmName,
            description: cmDesc,
            conversionType,
            format,
            unit,
            coeffs,
            coeffsLinear,
          });
        }

        i = blockEnd + 2;
        continue;
      }
      i++;
    }

    return { name, comment, measurements, characteristics, compuMethods };
  };

  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (!tok.quoted && tok.value === "/begin") {
      const kind = tokens[idx + 1]?.value ?? "";
      const blockEnd = findMatchingEnd(tokens, idx + 2, kind);
      if (kind === "PROJECT") {
        projectName = tokens[idx + 2]?.value ?? projectName;
        projectComment = tokens[idx + 3]?.quoted ? tokens[idx + 3]!.value : "";
        let inner = idx + (tokens[idx + 3]?.quoted ? 4 : 3);
        while (inner < blockEnd) {
          if (!tokens[inner]!.quoted && tokens[inner]!.value === "/begin" && tokens[inner + 1]?.value === "MODULE") {
            const modEnd = findMatchingEnd(tokens, inner + 2, "MODULE");
            modules.push(parseModuleBlock(inner + 2, modEnd));
            inner = modEnd + 2;
            continue;
          }
          inner++;
        }
        idx = blockEnd + 2;
        continue;
      } else if (kind === "MODULE") {
        modules.push(parseModuleBlock(idx + 2, blockEnd));
        idx = blockEnd + 2;
        continue;
      }
    }
    idx++;
  }

  return {
    projectName,
    projectComment,
    modules,
    measurements: modules.flatMap((m) => m.measurements),
    characteristics: modules.flatMap((m) => m.characteristics),
    compuMethods: modules.flatMap((m) => m.compuMethods),
  };
}

/**
 * Convert raw ECU integer/float value to physical engineering units using an A2L `COMPU_METHOD`.
 */
export function rawToPhys(method: A2lCompuMethod | undefined, raw: number): number {
  if (!method || method.conversionType === "IDENTICAL") {
    return raw;
  }
  if (method.conversionType === "LINEAR" && method.coeffsLinear) {
    const [a, b] = method.coeffsLinear;
    return a * raw + b;
  }
  if (method.conversionType === "RAT_FUNC" && method.coeffs) {
    const [a, b, c, d, e, f] = method.coeffs;
    // ASAM MCD-2 MC: INT = (a*X^2 + b*X + c) / (d*X^2 + e*X + f)
    // Linear case: a == 0, d == 0 => INT * (e*X + f) = b*X + c => X*(b - INT*e) = INT*f - c
    if (a === 0 && d === 0) {
      const denom = b - raw * e;
      if (denom === 0) {
        throw new Error(`Degenerate RAT_FUNC division by zero in COMPU_METHOD '${method.name}'`);
      }
      return (raw * f - c) / denom;
    }
    // General quadratic: (a - raw*d)*X^2 + (b - raw*e)*X + (c - raw*f) = 0
    const qa = a - raw * d;
    const qb = b - raw * e;
    const qc = c - raw * f;
    if (qa === 0) {
      return qb === 0 ? 0 : -qc / qb;
    }
    const disc = qb * qb - 4 * qa * qc;
    if (disc < 0) {
      throw new Error(`RAT_FUNC discriminant < 0 for raw=${raw} in '${method.name}'`);
    }
    return (-qb + Math.sqrt(disc)) / (2 * qa);
  }
  return raw;
}

/**
 * Convert physical engineering value to raw ECU value using an A2L `COMPU_METHOD`.
 */
export function physToRaw(method: A2lCompuMethod | undefined, phys: number): number {
  if (!method || method.conversionType === "IDENTICAL") {
    return phys;
  }
  if (method.conversionType === "LINEAR" && method.coeffsLinear) {
    const [a, b] = method.coeffsLinear;
    if (a === 0) {
      throw new Error(`Degenerate LINEAR slope 0 in COMPU_METHOD '${method.name}'`);
    }
    return (phys - b) / a;
  }
  if (method.conversionType === "RAT_FUNC" && method.coeffs) {
    const [a, b, c, d, e, f] = method.coeffs;
    const denom = d * phys * phys + e * phys + f;
    if (denom === 0) {
      throw new Error(`RAT_FUNC denominator is zero at phys=${phys} in '${method.name}'`);
    }
    return (a * phys * phys + b * phys + c) / denom;
  }
  return phys;
}

// ── ASAM MCD-1 XCP 1.x Binary CTO / DTO Codec ──

export const XCP_CMD = {
  CONNECT: 0xff,
  DISCONNECT: 0xfe,
  GET_STATUS: 0xfd,
  SET_MTA: 0xf6,
  UPLOAD: 0xf5,
  SHORT_UPLOAD: 0xf4,
  DOWNLOAD: 0xf0,
} as const;

export const XCP_PID = {
  RES: 0xff,
  ERR: 0xfe,
  EV: 0xfd,
  SERV: 0xfc,
} as const;

export type XcpCommand =
  | { readonly cmd: typeof XCP_CMD.CONNECT; readonly mode?: number | undefined }
  | { readonly cmd: typeof XCP_CMD.DISCONNECT }
  | { readonly cmd: typeof XCP_CMD.GET_STATUS }
  | {
      readonly cmd: typeof XCP_CMD.SET_MTA;
      readonly address: number;
      readonly addressExt?: number | undefined;
      readonly littleEndian?: boolean | undefined;
    }
  | { readonly cmd: typeof XCP_CMD.UPLOAD; readonly size: number }
  | {
      readonly cmd: typeof XCP_CMD.SHORT_UPLOAD;
      readonly size: number;
      readonly address: number;
      readonly addressExt?: number | undefined;
      readonly littleEndian?: boolean | undefined;
    }
  | { readonly cmd: typeof XCP_CMD.DOWNLOAD; readonly data: Uint8Array };

export interface XcpResponse {
  readonly ok: boolean;
  readonly pid: number;
  readonly errorCode?: number | undefined;
  readonly payload: Uint8Array;
}

/**
 * Encode an XCP 1.x CTO command packet.
 */
export function encodeXcpCommand(command: XcpCommand): Uint8Array {
  switch (command.cmd) {
    case XCP_CMD.CONNECT:
      return new Uint8Array([XCP_CMD.CONNECT, (command.mode ?? 0) & 0xff]);
    case XCP_CMD.DISCONNECT:
      return new Uint8Array([XCP_CMD.DISCONNECT]);
    case XCP_CMD.GET_STATUS:
      return new Uint8Array([XCP_CMD.GET_STATUS]);
    case XCP_CMD.SET_MTA: {
      const buf = new Uint8Array(8);
      buf[0] = XCP_CMD.SET_MTA;
      buf[1] = 0;
      buf[2] = 0;
      buf[3] = (command.addressExt ?? 0) & 0xff;
      new DataView(buf.buffer).setUint32(4, command.address >>> 0, command.littleEndian ?? true);
      return buf;
    }
    case XCP_CMD.UPLOAD:
      return new Uint8Array([XCP_CMD.UPLOAD, command.size & 0xff]);
    case XCP_CMD.SHORT_UPLOAD: {
      const buf = new Uint8Array(8);
      buf[0] = XCP_CMD.SHORT_UPLOAD;
      buf[1] = command.size & 0xff;
      buf[2] = 0;
      buf[3] = (command.addressExt ?? 0) & 0xff;
      new DataView(buf.buffer).setUint32(4, command.address >>> 0, command.littleEndian ?? true);
      return buf;
    }
    case XCP_CMD.DOWNLOAD: {
      const len = command.data.byteLength & 0xff;
      const buf = new Uint8Array(2 + len);
      buf[0] = XCP_CMD.DOWNLOAD;
      buf[1] = len;
      buf.set(command.data.subarray(0, len), 2);
      return buf;
    }
  }
}

/**
 * Decode an XCP 1.x DTO response packet (`0xFF` RES or `0xFE` ERR).
 */
export function decodeXcpResponse(packet: Uint8Array): XcpResponse {
  if (packet.byteLength < 1) {
    throw new Error("Empty XCP response packet");
  }
  const pid = packet[0]!;
  if (pid === XCP_PID.RES) {
    return { ok: true, pid, payload: packet.slice(1) };
  }
  if (pid === XCP_PID.ERR) {
    return {
      ok: false,
      pid,
      errorCode: packet[1] ?? 0,
      payload: packet.slice(2),
    };
  }
  return { ok: false, pid, payload: packet.slice(1) };
}

export interface XcpTransport {
  sendCommand(cto: Uint8Array): Promise<Uint8Array>;
}

/**
 * In-memory XCP 1.x ECU slave emulator for SIL/HIL verification.
 */
export class InMemoryXcpEcuTransport implements XcpTransport {
  private readonly memory = new Map<number, number>();
  private connected = false;
  private mta = 0;
  private readonly littleEndian: boolean;

  constructor(options: { readonly littleEndian?: boolean | undefined } = {}) {
    this.littleEndian = options.littleEndian ?? true;
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public getMta(): number {
    return this.mta;
  }

  public writeMemory(address: number, bytes: Uint8Array): void {
    for (let i = 0; i < bytes.byteLength; i++) {
      this.memory.set((address + i) >>> 0, bytes[i]!);
    }
  }

  public readMemory(address: number, size: number): Uint8Array {
    const out = new Uint8Array(size);
    for (let i = 0; i < size; i++) {
      out[i] = this.memory.get((address + i) >>> 0) ?? 0;
    }
    return out;
  }

  public async sendCommand(cto: Uint8Array): Promise<Uint8Array> {
    if (cto.byteLength < 1) {
      return new Uint8Array([XCP_PID.ERR, 0x22]); // ERR_CMD_SYNTAX
    }
    const cmd = cto[0]!;

    if (cmd === XCP_CMD.CONNECT) {
      this.connected = true;
      // RES + resource + commModeBasic + maxCto + maxDto(2) + protocolVer + transportVer
      return new Uint8Array([XCP_PID.RES, 0x05, this.littleEndian ? 0x00 : 0x01, 0xff, 0xff, 0x00, 0x01, 0x01]);
    }

    if (!this.connected) {
      return new Uint8Array([XCP_PID.ERR, 0x20]); // ERR_CMD_BUSY / disconnected
    }

    if (cmd === XCP_CMD.DISCONNECT) {
      this.connected = false;
      return new Uint8Array([XCP_PID.RES]);
    }

    if (cmd === XCP_CMD.GET_STATUS) {
      return new Uint8Array([XCP_PID.RES, 0x01, 0x00, 0x00, 0x00, 0x00]);
    }

    if (cmd === XCP_CMD.SET_MTA) {
      if (cto.byteLength < 8) return new Uint8Array([XCP_PID.ERR, 0x22]);
      this.mta = new DataView(cto.buffer, cto.byteOffset, cto.byteLength).getUint32(4, this.littleEndian);
      return new Uint8Array([XCP_PID.RES]);
    }

    if (cmd === XCP_CMD.UPLOAD) {
      const size = cto[1] ?? 0;
      const data = this.readMemory(this.mta, size);
      this.mta = (this.mta + size) >>> 0;
      const res = new Uint8Array(1 + size);
      res[0] = XCP_PID.RES;
      res.set(data, 1);
      return res;
    }

    if (cmd === XCP_CMD.SHORT_UPLOAD) {
      if (cto.byteLength < 8) return new Uint8Array([XCP_PID.ERR, 0x22]);
      const size = cto[1] ?? 0;
      const addr = new DataView(cto.buffer, cto.byteOffset, cto.byteLength).getUint32(4, this.littleEndian);
      this.mta = (addr + size) >>> 0;
      const data = this.readMemory(addr, size);
      const res = new Uint8Array(1 + size);
      res[0] = XCP_PID.RES;
      res.set(data, 1);
      return res;
    }

    if (cmd === XCP_CMD.DOWNLOAD) {
      const size = cto[1] ?? 0;
      if (cto.byteLength < 2 + size) return new Uint8Array([XCP_PID.ERR, 0x22]);
      const slice = cto.subarray(2, 2 + size);
      this.writeMemory(this.mta, slice);
      this.mta = (this.mta + size) >>> 0;
      return new Uint8Array([XCP_PID.RES]);
    }

    return new Uint8Array([XCP_PID.ERR, 0x20]); // ERR_CMD_UNKNOWN
  }
}

function getDataTypeByteLength(dt: A2lDataType): number {
  switch (dt) {
    case "UBYTE":
    case "SBYTE":
      return 1;
    case "UWORD":
    case "SWORD":
      return 2;
    case "ULONG":
    case "SLONG":
    case "FLOAT32_IEEE":
      return 4;
    case "A_UINT64":
    case "A_INT64":
    case "FLOAT64_IEEE":
      return 8;
  }
}

function decodeRawScalar(bytes: Uint8Array, dt: A2lDataType, littleEndian: boolean): number {
  const size = getDataTypeByteLength(dt);
  const padded = new Uint8Array(size);
  padded.set(bytes.subarray(0, size));
  const view = new DataView(padded.buffer);
  switch (dt) {
    case "UBYTE":
      return view.getUint8(0);
    case "SBYTE":
      return view.getInt8(0);
    case "UWORD":
      return view.getUint16(0, littleEndian);
    case "SWORD":
      return view.getInt16(0, littleEndian);
    case "ULONG":
      return view.getUint32(0, littleEndian);
    case "SLONG":
      return view.getInt32(0, littleEndian);
    case "FLOAT32_IEEE":
      return view.getFloat32(0, littleEndian);
    case "FLOAT64_IEEE":
      return view.getFloat64(0, littleEndian);
    case "A_UINT64":
      return Number(view.getBigUint64(0, littleEndian));
    case "A_INT64":
      return Number(view.getBigInt64(0, littleEndian));
  }
}

function encodeRawScalar(value: number, dt: A2lDataType, littleEndian: boolean): Uint8Array {
  const size = getDataTypeByteLength(dt);
  const buf = new Uint8Array(size);
  const view = new DataView(buf.buffer);
  switch (dt) {
    case "UBYTE":
      view.setUint8(0, Math.round(value) & 0xff);
      break;
    case "SBYTE":
      view.setInt8(0, Math.round(value));
      break;
    case "UWORD":
      view.setUint16(0, Math.round(value) & 0xffff, littleEndian);
      break;
    case "SWORD":
      view.setInt16(0, Math.round(value), littleEndian);
      break;
    case "ULONG":
      view.setUint32(0, Math.round(value) >>> 0, littleEndian);
      break;
    case "SLONG":
      view.setInt32(0, Math.round(value), littleEndian);
      break;
    case "FLOAT32_IEEE":
      view.setFloat32(0, value, littleEndian);
      break;
    case "FLOAT64_IEEE":
      view.setFloat64(0, value, littleEndian);
      break;
    case "A_UINT64":
      view.setBigUint64(0, BigInt(Math.round(value)), littleEndian);
      break;
    case "A_INT64":
      view.setBigInt64(0, BigInt(Math.round(value)), littleEndian);
      break;
  }
  return buf;
}

export interface XcpHilParticipantOptions {
  readonly id: string;
  readonly modelName?: string | undefined;
  readonly a2l: A2lDocument | string;
  readonly transport: XcpTransport;
  readonly measurements?: readonly string[] | undefined;
  readonly characteristics?: readonly string[] | undefined;
  readonly littleEndian?: boolean | undefined;
}

/**
 * ASAM MCD-1 XCP / MCD-2 A2L Co-Simulation HIL Participant.
 *
 * Maps A2L `CHARACTERISTIC` symbols to FMI inputs (written via `SET_MTA` + `DOWNLOAD`)
 * and A2L `MEASUREMENT` symbols to FMI outputs (read via `SHORT_UPLOAD`).
 */
export class XcpHilParticipant implements CoSimParticipant {
  public readonly id: string;
  public readonly modelName: string;
  public readonly metadata: ParticipantMetadata;

  private readonly doc: A2lDocument;
  private readonly transport: XcpTransport;
  private readonly compuMap = new Map<string, A2lCompuMethod>();
  private readonly activeMeasurements: A2lMeasurement[] = [];
  private readonly activeCharacteristics: A2lCharacteristic[] = [];
  private readonly littleEndian: boolean;

  private readonly pendingInputs = new Map<string, number>();
  private readonly outputs = new Map<string, number>();

  constructor(options: XcpHilParticipantOptions) {
    this.id = options.id;
    this.doc = typeof options.a2l === "string" ? parseA2l(options.a2l) : options.a2l;
    this.modelName = options.modelName ?? `XCP_${this.doc.projectName}_${options.id}`;
    this.transport = options.transport;
    this.littleEndian = options.littleEndian ?? true;

    for (const cm of this.doc.compuMethods) {
      this.compuMap.set(cm.name, cm);
    }

    const measNames = options.measurements ? new Set(options.measurements) : null;
    for (const m of this.doc.measurements) {
      if (!measNames || measNames.has(m.name)) {
        this.activeMeasurements.push(m);
        this.outputs.set(m.name, 0);
      }
    }

    const charNames = options.characteristics ? new Set(options.characteristics) : null;
    for (const c of this.doc.characteristics) {
      if (!charNames || charNames.has(c.name)) {
        this.activeCharacteristics.push(c);
      }
    }

    const variables: ParticipantVariable[] = [
      ...this.activeCharacteristics.map((c) => ({
        name: c.name,
        causality: "input" as const,
        type: "Real" as const,
        unit: this.compuMap.get(c.compuMethod)?.unit,
        description: c.description || `A2L CHARACTERISTIC ${c.name}`,
      })),
      ...this.activeMeasurements.map((m) => ({
        name: m.name,
        causality: "output" as const,
        type: "Real" as const,
        unit: this.compuMap.get(m.compuMethod)?.unit,
        description: m.description || `A2L MEASUREMENT ${m.name}`,
      })),
    ];

    this.metadata = {
      participantId: this.id,
      modelName: this.modelName,
      type: "external",
      classKind: "block",
      description: `ASAM XCP 1.x / A2L HIL participant (${this.doc.projectName})`,
      variables,
      timestamp: new Date().toISOString(),
    };
  }

  public getA2lDocument(): A2lDocument {
    return this.doc;
  }

  private async sendChecked(cmd: XcpCommand): Promise<XcpResponse> {
    const raw = await this.transport.sendCommand(encodeXcpCommand(cmd));
    const resp = decodeXcpResponse(raw);
    if (!resp.ok) {
      throw new Error(
        `XCP command 0x${cmd.cmd.toString(16)} failed with error 0x${(resp.errorCode ?? 0).toString(16)}`,
      );
    }
    return resp;
  }

  public async initialize(_startTime: number, _stopTime: number, _stepSize: number): Promise<void> {
    await this.sendChecked({ cmd: XCP_CMD.CONNECT, mode: 0 });
    await this.sendChecked({ cmd: XCP_CMD.GET_STATUS });
  }

  public async setInputs(values: Map<string, CosimValue>): Promise<void> {
    for (const [k, v] of values.entries()) {
      if (typeof v === "number" && Number.isFinite(v)) {
        this.pendingInputs.set(k, v);
      }
    }
  }

  public async doStep(_currentTime: number, _stepSize: number): Promise<void> {
    for (const c of this.activeCharacteristics) {
      const phys = this.pendingInputs.get(c.name);
      if (phys === undefined) continue;
      const cm = this.compuMap.get(c.compuMethod);
      const raw = physToRaw(cm, phys);
      const dt = c.dataType ?? "UWORD";
      const bytes = encodeRawScalar(raw, dt, this.littleEndian);
      await this.sendChecked({ cmd: XCP_CMD.SET_MTA, address: c.address, littleEndian: this.littleEndian });
      await this.sendChecked({ cmd: XCP_CMD.DOWNLOAD, data: bytes });
    }

    for (const m of this.activeMeasurements) {
      const byteLen = getDataTypeByteLength(m.dataType);
      const resp = await this.sendChecked({
        cmd: XCP_CMD.SHORT_UPLOAD,
        size: byteLen,
        address: m.ecuAddress,
        littleEndian: this.littleEndian,
      });
      const raw = decodeRawScalar(resp.payload, m.dataType, this.littleEndian);
      const cm = this.compuMap.get(m.compuMethod);
      this.outputs.set(m.name, rawToPhys(cm, raw));
    }
  }

  public async getOutputs(): Promise<Map<string, CosimValue>> {
    const out = new Map<string, CosimValue>();
    for (const [k, v] of this.outputs.entries()) {
      out.set(k, v);
    }
    return out;
  }

  public async terminate(): Promise<void> {
    await this.sendChecked({ cmd: XCP_CMD.DISCONNECT });
  }
}
