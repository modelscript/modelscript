// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Vector CAN / CAN-FD DBC parser and binary frame codec.
 */

import { linearLineToText } from "@modelscript/dsl";
import type {
  DbcAttribute,
  DbcAttributeDef,
  DbcBitTiming,
  DbcComment,
  DbcDocument,
  DbcMessage,
  DbcNode,
  DbcObjectType,
  DbcSignal,
} from "../types.js";
import { parseCanDbcLinearLines } from "./wasm-loader.js";

const EXTENDED_ID_FLAG = 0x80000000;
const CAN_ID_MASK = 0x1fffffff;
const DEFAULT_BAUDRATE = 500_000;

/**
 * Decodes a raw DBC CAN message ID (where bit 31 = 0x80000000 indicates extended 29-bit ID).
 */
export function decodeDbcCanId(rawId: number): { id: number; isExtended: boolean; rawId: number } {
  const unsigned = rawId >>> 0;
  const isExtended = (unsigned & EXTENDED_ID_FLAG) !== 0;
  const id = (unsigned & CAN_ID_MASK) >>> 0;
  return { id, isExtended, rawId: unsigned };
}

/**
 * Computes the flat DBC bit positions (`byte * 8 + bitInByte`) for a signal from LSB (index 0)
 * to MSB (index `bitLength - 1`).
 */
export function getSignalBitPositions(startBit: number, bitLength: number, byteOrder: "intel" | "motorola"): number[] {
  if (bitLength <= 0 || !Number.isFinite(startBit) || !Number.isFinite(bitLength)) {
    return [];
  }
  const positions = new Array<number>(bitLength);
  if (byteOrder === "intel") {
    for (let k = 0; k < bitLength; k++) {
      positions[k] = startBit + k;
    }
    return positions;
  }

  // Motorola (big-endian / Vector DBC forward MSB0 numbering):
  // startBit is the MSB; stepping toward LSB decrements within the byte and
  // wraps from bit 0 of byte B to bit 7 of byte B+1 (+15).
  let pos = startBit;
  for (let s = 0; s < bitLength; s++) {
    positions[bitLength - 1 - s] = pos;
    pos = pos % 8 === 0 ? pos + 15 : pos - 1;
  }
  return positions;
}

interface IndexedStatement {
  text: string;
  line: number;
}

function splitDbcStatements(source: string): IndexedStatement[] {
  const lines = parseCanDbcLinearLines(source);
  const result: IndexedStatement[] = [];
  let inMultilinePrefix: string | null = null;
  let buffer = "";
  let bufferLine = 1;

  const isTerminatedOutsideQuotes = (text: string): boolean => {
    let q = false;
    let escaped = false;
    let lastSemi = -1;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === "\\" && q) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        q = !q;
        continue;
      }
      if (!q && ch === ";") {
        lastSemi = i;
      }
    }
    return !q && lastSemi !== -1 && text.slice(lastSemi + 1).trim() === "";
  };

  for (let i = 0; i < lines.length; i++) {
    const lineObj = lines[i]!;
    const trimmed = linearLineToText(lineObj);
    const lineNum = lineObj.row + 1;

    if (inMultilinePrefix !== null) {
      buffer += "\n" + trimmed;
      if (isTerminatedOutsideQuotes(buffer)) {
        result.push({ text: buffer.trim(), line: bufferLine });
        inMultilinePrefix = null;
        buffer = "";
      }
      continue;
    }

    if (trimmed === "") continue;

    if (/^(CM_|BA_DEF_|BA_DEF_DEF_|BA_|VAL_)\s+/.test(trimmed)) {
      if (isTerminatedOutsideQuotes(trimmed)) {
        result.push({ text: trimmed, line: lineNum });
      } else {
        inMultilinePrefix = trimmed.split(/\s+/)[0] ?? "";
        buffer = trimmed;
        bufferLine = lineNum;
      }
      continue;
    }

    result.push({ text: trimmed, line: lineNum });
  }

  if (buffer.trim().length > 0) {
    result.push({ text: buffer.trim(), line: bufferLine });
  }

  return result;
}

function unescapeDbcString(s: string): string {
  return s.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function parseDbcScalarValue(raw: string): string | number {
  const t = raw.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return unescapeDbcString(t.slice(1, -1));
  }
  const num = Number(t);
  return Number.isFinite(num) ? num : t;
}

/**
 * Parses a Vector CAN / CAN-FD `.dbc` text source into a structured `DbcDocument`.
 */
export function parseDbc(source: string, filename?: string): DbcDocument {
  const statements = splitDbcStatements(source);

  let version = "";
  const newSymbols: string[] = [];
  let bitTiming: DbcBitTiming | undefined;
  const nodes: DbcNode[] = [];
  const nodeMap = new Map<string, DbcNode>();
  const messages: DbcMessage[] = [];
  const attributeDefs: DbcAttributeDef[] = [];
  const attributes: DbcAttribute[] = [];
  const comments: DbcComment[] = [];

  let inNsBlock = false;
  let currentMsg: DbcMessage | null = null;

  const findMessage = (id: number, isExtended: boolean): DbcMessage | undefined => {
    return messages.find((m) => m.id === id && m.isExtended === isExtended) ?? messages.find((m) => m.id === id);
  };

  for (const stmt of statements) {
    const line = stmt.text;

    if (inNsBlock) {
      if (/^(BS_|BU_)\s*:/.test(line) || /^(BO_|CM_|BA_DEF_|BA_DEF_DEF_|BA_|VAL_)\s+/.test(line)) {
        inNsBlock = false;
      } else {
        const tokens = line.split(/\s+/).filter(Boolean);
        for (const tok of tokens) {
          if (tok !== ":") newSymbols.push(tok);
        }
        continue;
      }
    }

    if (line.startsWith("VERSION")) {
      const m = line.match(/^VERSION\s+"((?:\\.|[^"\\])*)"/);
      if (m) {
        version = unescapeDbcString(m[1] ?? "");
      }
      continue;
    }

    if (/^NS_\s*:/.test(line)) {
      inNsBlock = true;
      const rest = line.replace(/^NS_\s*:\s*/, "").trim();
      if (rest) {
        newSymbols.push(...rest.split(/\s+/).filter(Boolean));
      }
      continue;
    }

    if (/^BS_\s*:/.test(line)) {
      const rest = line.replace(/^BS_\s*:\s*/, "").trim();
      if (rest) {
        const m = rest.match(/^(\d+)(?:\s*:\s*(\d+)\s*,\s*(\d+))?/);
        if (m) {
          bitTiming = {
            baudrate: Number(m[1]),
            ...(m[2] !== undefined ? { btr1: Number(m[2]) } : {}),
            ...(m[3] !== undefined ? { btr2: Number(m[3]) } : {}),
          };
        }
      } else {
        bitTiming = {};
      }
      continue;
    }

    if (/^BU_\s*:/.test(line)) {
      const rest = line.replace(/^BU_\s*:\s*/, "").trim();
      if (rest) {
        for (const name of rest.split(/\s+/).filter(Boolean)) {
          if (!nodeMap.has(name)) {
            const node: DbcNode = { name, line: stmt.line };
            nodeMap.set(name, node);
            nodes.push(node);
          }
        }
      }
      continue;
    }

    if (line.startsWith("BO_ ")) {
      const m = line.match(/^BO_\s+(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(-?\d+)\s+(\S+)/);
      if (m) {
        const decoded = decodeDbcCanId(Number(m[1]));
        const msg: DbcMessage = {
          id: decoded.id,
          rawId: decoded.rawId,
          isExtended: decoded.isExtended,
          name: m[2]!,
          dlc: Number(m[3]),
          transmitter: m[4]!,
          signals: [],
          line: stmt.line,
        };
        messages.push(msg);
        currentMsg = msg;
      }
      continue;
    }

    if (line.startsWith("SG_ ")) {
      const m = line.match(
        /^SG_\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(M|m\d+))?\s*:\s*(-?\d+)\|(-?\d+)@([01])([+-])\s*\(\s*([^,\s)]+)\s*,\s*([^)\s]+)\s*\)\s*\[\s*([^|\s\]]+)\s*\|\s*([^\]]+)\s*\]\s*"((?:\\.|[^"\\])*)"\s*(.*)$/,
      );
      if (m && currentMsg) {
        const muxToken = m[2];
        let muxIndicator: "M" | number | undefined;
        if (muxToken === "M") {
          muxIndicator = "M";
        } else if (muxToken && muxToken.startsWith("m")) {
          muxIndicator = Number(muxToken.slice(1));
        }

        const receivers = (m[12] ?? "")
          .split(/[\s,]+/)
          .map((r) => r.trim())
          .filter(Boolean);

        const sig: DbcSignal = {
          name: m[1]!,
          startBit: Number(m[3]),
          bitLength: Number(m[4]),
          byteOrder: m[5] === "0" ? "motorola" : "intel",
          isSigned: m[6] === "-",
          factor: Number(m[7]),
          offset: Number(m[8]),
          min: Number(m[9]),
          max: Number(m[10]),
          unit: unescapeDbcString(m[11] ?? ""),
          receivers,
          ...(muxIndicator !== undefined ? { muxIndicator } : {}),
          line: stmt.line,
        };
        currentMsg.signals.push(sig);
      }
      continue;
    }

    if (line.startsWith("CM_")) {
      const sigCm = line.match(/^CM_\s+SG_\s+(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s+"((?:\\.|[^"\\])*)"\s*;?\s*$/s);
      if (sigCm) {
        const decoded = decodeDbcCanId(Number(sigCm[1]));
        const text = unescapeDbcString(sigCm[3] ?? "");
        const comment: DbcComment = {
          objectType: "SG_",
          messageId: decoded.id,
          isExtended: decoded.isExtended,
          signalName: sigCm[2]!,
          text,
          line: stmt.line,
        };
        comments.push(comment);
        const msg = findMessage(decoded.id, decoded.isExtended);
        const sig = msg?.signals.find((s) => s.name === sigCm[2]);
        if (sig) sig.comment = text;
        continue;
      }

      const boCm = line.match(/^CM_\s+BO_\s+(\d+)\s+"((?:\\.|[^"\\])*)"\s*;?\s*$/s);
      if (boCm) {
        const decoded = decodeDbcCanId(Number(boCm[1]));
        const text = unescapeDbcString(boCm[2] ?? "");
        comments.push({
          objectType: "BO_",
          messageId: decoded.id,
          isExtended: decoded.isExtended,
          text,
          line: stmt.line,
        });
        const msg = findMessage(decoded.id, decoded.isExtended);
        if (msg) msg.comment = text;
        continue;
      }

      const buCm = line.match(/^CM_\s+BU_\s+([A-Za-z_][A-Za-z0-9_]*)\s+"((?:\\.|[^"\\])*)"\s*;?\s*$/s);
      if (buCm) {
        const text = unescapeDbcString(buCm[2] ?? "");
        comments.push({
          objectType: "BU_",
          targetName: buCm[1]!,
          text,
          line: stmt.line,
        });
        const node = nodeMap.get(buCm[1]!);
        if (node) node.comment = text;
        continue;
      }

      const netCm = line.match(/^CM_\s+"((?:\\.|[^"\\])*)"\s*;?\s*$/s);
      if (netCm) {
        comments.push({
          objectType: "",
          text: unescapeDbcString(netCm[1] ?? ""),
          line: stmt.line,
        });
      }
      continue;
    }

    if (line.startsWith("BA_DEF_DEF_")) {
      const m = line.match(/^BA_DEF_DEF_\s+"([^"]+)"\s+(.*?)\s*;?\s*$/s);
      if (m) {
        const name = m[1]!;
        const defVal = parseDbcScalarValue(m[2] ?? "");
        const attrDef = attributeDefs.find((d) => d.name === name);
        if (attrDef) attrDef.defaultValue = defVal;
      }
      continue;
    }

    if (line.startsWith("BA_DEF_")) {
      const m = line.match(/^BA_DEF_\s+(?:(BU_|BO_|SG_|EV_)\s+)?"([^"]+)"\s+([A-Za-z]+)\s*(.*?)\s*;?\s*$/s);
      if (m) {
        const objectType = (m[1] ?? "") as DbcObjectType;
        const name = m[2]!;
        const valueType = m[3]!;
        const rest = (m[4] ?? "").trim();
        let min: number | undefined;
        let max: number | undefined;
        let enumValues: string[] | undefined;

        if (valueType === "ENUM") {
          enumValues = Array.from(rest.matchAll(/"((?:\\.|[^"\\])*)"/g)).map((e) => unescapeDbcString(e[1] ?? ""));
        } else if (valueType === "INT" || valueType === "FLOAT" || valueType === "HEX") {
          const parts = rest.split(/\s+/).filter(Boolean);
          if (parts.length >= 2) {
            const p0 = Number(parts[0]);
            const p1 = Number(parts[1]);
            if (Number.isFinite(p0)) min = p0;
            if (Number.isFinite(p1)) max = p1;
          }
        }

        attributeDefs.push({
          objectType,
          name,
          valueType,
          ...(min !== undefined ? { min } : {}),
          ...(max !== undefined ? { max } : {}),
          ...(enumValues !== undefined ? { enumValues } : {}),
          line: stmt.line,
        });
      }
      continue;
    }

    if (line.startsWith("BA_ ")) {
      const sgBa = line.match(/^BA_\s+"([^"]+)"\s+SG_\s+(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s+(.*?)\s*;?\s*$/s);
      if (sgBa) {
        const decoded = decodeDbcCanId(Number(sgBa[2]));
        attributes.push({
          name: sgBa[1]!,
          objectType: "SG_",
          messageId: decoded.id,
          isExtended: decoded.isExtended,
          signalName: sgBa[3]!,
          value: parseDbcScalarValue(sgBa[4] ?? ""),
          line: stmt.line,
        });
        continue;
      }

      const boBa = line.match(/^BA_\s+"([^"]+)"\s+BO_\s+(\d+)\s+(.*?)\s*;?\s*$/s);
      if (boBa) {
        const decoded = decodeDbcCanId(Number(boBa[2]));
        attributes.push({
          name: boBa[1]!,
          objectType: "BO_",
          messageId: decoded.id,
          isExtended: decoded.isExtended,
          value: parseDbcScalarValue(boBa[3] ?? ""),
          line: stmt.line,
        });
        continue;
      }

      const buBa = line.match(/^BA_\s+"([^"]+)"\s+BU_\s+([A-Za-z_][A-Za-z0-9_]*)\s+(.*?)\s*;?\s*$/s);
      if (buBa) {
        attributes.push({
          name: buBa[1]!,
          objectType: "BU_",
          targetName: buBa[2]!,
          value: parseDbcScalarValue(buBa[3] ?? ""),
          line: stmt.line,
        });
        continue;
      }

      const netBa = line.match(/^BA_\s+"([^"]+)"\s+(.*?)\s*;?\s*$/s);
      if (netBa) {
        attributes.push({
          name: netBa[1]!,
          objectType: "",
          value: parseDbcScalarValue(netBa[2] ?? ""),
          line: stmt.line,
        });
      }
      continue;
    }

    if (line.startsWith("VAL_ ")) {
      const m = line.match(/^VAL_\s+(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s+(.*?)\s*;?\s*$/s);
      if (m) {
        const decoded = decodeDbcCanId(Number(m[1]));
        const msg = findMessage(decoded.id, decoded.isExtended);
        const sig = msg?.signals.find((s) => s.name === m[2]);
        if (sig) {
          const table: Record<number, string> = {};
          const pairs = (m[3] ?? "").matchAll(/(-?\d+)\s+"((?:\\.|[^"\\])*)"/g);
          for (const pair of pairs) {
            table[Number(pair[1])] = unescapeDbcString(pair[2] ?? "");
          }
          sig.valueTable = table;
        }
      }
    }
  }

  let baudrate = DEFAULT_BAUDRATE;
  const baudAttr = attributes.find((a) => a.objectType === "" && a.name.toLowerCase() === "baudrate");
  if (baudAttr && typeof baudAttr.value === "number" && baudAttr.value > 0) {
    baudrate = baudAttr.value;
  } else {
    const baudDef = attributeDefs.find((d) => d.objectType === "" && d.name.toLowerCase() === "baudrate");
    if (baudDef && typeof baudDef.defaultValue === "number" && baudDef.defaultValue > 0) {
      baudrate = baudDef.defaultValue;
    } else if (bitTiming?.baudrate && bitTiming.baudrate > 0) {
      baudrate = bitTiming.baudrate;
    }
  }

  return {
    ...(filename !== undefined ? { filename } : {}),
    version,
    newSymbols,
    ...(bitTiming !== undefined ? { bitTiming } : {}),
    nodes,
    messages,
    attributeDefs,
    attributes,
    comments,
    baudrate,
    rawText: source,
  };
}

function findMessageForCodec(doc: DbcDocument, messageId: number, isExtended?: boolean): DbcMessage {
  const normalizedId = (messageId & CAN_ID_MASK) >>> 0;
  let msg: DbcMessage | undefined;
  if (isExtended !== undefined) {
    msg = doc.messages.find((m) => m.id === normalizedId && m.isExtended === isExtended);
  } else {
    msg = doc.messages.find((m) => m.id === normalizedId);
  }
  if (!msg) {
    throw new Error(`CAN message ID 0x${normalizedId.toString(16)} not found in DBC document.`);
  }
  return msg;
}

function extractRawSignalValue(sig: DbcSignal, payload: Uint8Array): number {
  const positions = getSignalBitPositions(sig.startBit, sig.bitLength, sig.byteOrder);
  let rawBig = 0n;
  for (let k = 0; k < positions.length; k++) {
    const bitPos = positions[k]!;
    const byteIdx = Math.floor(bitPos / 8);
    const bitInByte = bitPos % 8;
    if (byteIdx >= 0 && byteIdx < payload.length) {
      const byteVal = payload[byteIdx] ?? 0;
      if (((byteVal >> bitInByte) & 1) !== 0) {
        rawBig |= 1n << BigInt(k);
      }
    }
  }
  if (sig.isSigned && sig.bitLength > 0) {
    const signBit = 1n << BigInt(sig.bitLength - 1);
    if ((rawBig & signBit) !== 0n) {
      rawBig -= 1n << BigInt(sig.bitLength);
    }
  }
  return Number(rawBig);
}

function packRawSignalValue(sig: DbcSignal, payload: Uint8Array, rawNum: number): void {
  const positions = getSignalBitPositions(sig.startBit, sig.bitLength, sig.byteOrder);
  const mask = (1n << BigInt(sig.bitLength)) - 1n;
  const rawBig = BigInt(Math.trunc(rawNum)) & mask;
  for (let k = 0; k < positions.length; k++) {
    const bitPos = positions[k]!;
    const byteIdx = Math.floor(bitPos / 8);
    const bitInByte = bitPos % 8;
    if (byteIdx >= 0 && byteIdx < payload.length) {
      const bitVal = Number((rawBig >> BigInt(k)) & 1n);
      if (bitVal !== 0) {
        payload[byteIdx] = (payload[byteIdx] ?? 0) | (1 << bitInByte);
      } else {
        payload[byteIdx] = (payload[byteIdx] ?? 0) & ~(1 << bitInByte);
      }
    }
  }
}

/**
 * Decodes a raw CAN/CAN-FD payload (`Uint8Array`) into physical signal values keyed by signal name.
 */
export function decodeCanFrame(
  doc: DbcDocument,
  messageId: number,
  payload: Uint8Array,
  isExtended?: boolean,
): Record<string, number> {
  const msg = findMessageForCodec(doc, messageId, isExtended);
  const out: Record<string, number> = {};

  const muxSwitch = msg.signals.find((s) => s.muxIndicator === "M");
  let activeMuxValue: number | undefined;

  if (muxSwitch) {
    const muxRaw = extractRawSignalValue(muxSwitch, payload);
    const muxPhys = muxRaw * muxSwitch.factor + muxSwitch.offset;
    out[muxSwitch.name] = muxPhys;
    activeMuxValue = muxRaw;
  }

  for (const sig of msg.signals) {
    if (sig.muxIndicator === "M") continue;
    if (typeof sig.muxIndicator === "number") {
      if (activeMuxValue === undefined || sig.muxIndicator !== activeMuxValue) continue;
    }
    const raw = extractRawSignalValue(sig, payload);
    out[sig.name] = raw * sig.factor + sig.offset;
  }

  return out;
}

/**
 * Encodes physical signal values into a binary CAN/CAN-FD payload (`Uint8Array`) of size `msg.dlc`.
 */
export function encodeCanFrame(
  doc: DbcDocument,
  messageId: number,
  values: Record<string, number>,
  isExtended?: boolean,
): Uint8Array {
  const msg = findMessageForCodec(doc, messageId, isExtended);
  const dlc = Math.max(0, msg.dlc);
  const payload = new Uint8Array(dlc);

  const muxSwitch = msg.signals.find((s) => s.muxIndicator === "M");
  let activeMuxRaw: number | undefined;

  if (muxSwitch) {
    const physMux = values[muxSwitch.name];
    if (physMux !== undefined) {
      const factor = muxSwitch.factor === 0 ? 1 : muxSwitch.factor;
      activeMuxRaw = Math.round((physMux - muxSwitch.offset) / factor);
      packRawSignalValue(muxSwitch, payload, activeMuxRaw);
    }
  }

  for (const sig of msg.signals) {
    if (sig.muxIndicator === "M") continue;
    if (typeof sig.muxIndicator === "number") {
      if (activeMuxRaw === undefined || sig.muxIndicator !== activeMuxRaw) continue;
    }
    const physVal = values[sig.name];
    if (physVal === undefined) continue;
    const factor = sig.factor === 0 ? 1 : sig.factor;
    const raw = Math.round((physVal - sig.offset) / factor);
    packRawSignalValue(sig, payload, raw);
  }

  return payload;
}
