// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Formal bit-packing, frame-capacity, and KnownBitsValue physical-range verifier
 * with SI unit extraction for Vector CAN / CAN-FD (.dbc) databases.
 */

import { KnownBitsValue } from "@modelscript/runtime";
import { decodeDbcCanId, getSignalBitPositions } from "../parser/dbc-parser.js";

export type DbcFormalDiagnosticCode = "DBC_SIGNAL_OVERLAP" | "DBC_FRAME_OVERFLOW" | "DBC_BITWIDTH_OVERFLOW";

export interface DbcFormalDiagnostic {
  code: DbcFormalDiagnosticCode;
  severity: "error" | "warning";
  line: number;
  message: string;
  messageId?: number | undefined;
  signalName?: string | undefined;
}

export interface DbcSignalSpec {
  name: string;
  messageId: number;
  messageName: string;
  dlc: number;
  muxIndicator?: "M" | number | undefined;
  startBit: number;
  bitLength: number;
  endianness: "intel" | "motorola";
  isSigned: boolean;
  scale: number;
  offset: number;
  min: number;
  max: number;
  unit: string;
  line: number;
}

export interface DbcVerificationResult {
  verified: boolean;
  messagesChecked: number;
  signalsChecked: number;
  diagnostics: DbcFormalDiagnostic[];
  signalUnits: Record<string, string>;
}

interface ParsedFrame {
  id: number;
  name: string;
  dlc: number;
  line: number;
  signals: DbcSignalSpec[];
}

interface ParsedSignalMatch {
  name: string;
  muxIndicator?: "M" | number | undefined;
  startBit: number;
  bitLength: number;
  endianness: "intel" | "motorola";
  isSigned: boolean;
  scale: number;
  offset: number;
  min: number;
  max: number;
  unit: string;
  line: number;
}

const BO_LINE_RE = /^BO_\s+(\d+)\s+([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(-?\d+)\s+(\S+)/;
const SG_LINE_RE =
  /^SG_\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(M|m\d+))?\s*:\s*(-?\d+)\|(-?\d+)@([01])([+-])\s*\(\s*([^,\s)]+)\s*,\s*([^)\s]+)\s*\)\s*\[\s*([^|\s\]]+)\s*\|\s*([^\]]+?)\s*\]\s*"((?:\\.|[^"\\])*)"/;

function unescapeUnit(raw: string): string {
  return raw.replace(/\\"/g, '"').replace(/\\\\/g, "\\");
}

function parseSignalLine(trimmed: string, line: number): ParsedSignalMatch | null {
  const m = trimmed.match(SG_LINE_RE);
  if (!m) return null;

  const name = m[1];
  const muxToken = m[2];
  const startBitStr = m[3];
  const bitLenStr = m[4];
  const endianToken = m[5];
  const signToken = m[6];
  const scaleStr = m[7];
  const offsetStr = m[8];
  const minStr = m[9];
  const maxStr = m[10];
  const unitRaw = m[11] ?? "";

  if (
    name === undefined ||
    startBitStr === undefined ||
    bitLenStr === undefined ||
    endianToken === undefined ||
    signToken === undefined ||
    scaleStr === undefined ||
    offsetStr === undefined ||
    minStr === undefined ||
    maxStr === undefined
  ) {
    return null;
  }

  let muxIndicator: "M" | number | undefined;
  if (muxToken === "M") {
    muxIndicator = "M";
  } else if (muxToken !== undefined && muxToken.startsWith("m")) {
    muxIndicator = Number(muxToken.slice(1));
  }

  return {
    name,
    ...(muxIndicator !== undefined ? { muxIndicator } : {}),
    startBit: Number(startBitStr),
    bitLength: Number(bitLenStr),
    endianness: endianToken === "0" ? "motorola" : "intel",
    isSigned: signToken === "-",
    scale: Number(scaleStr),
    offset: Number(offsetStr),
    min: Number(minStr),
    max: Number(maxStr.trim()),
    unit: unescapeUnit(unitRaw),
    line,
  };
}

function parseDbcFrames(source: string): ParsedFrame[] {
  const lines = source.split(/\r?\n/);
  const frames: ParsedFrame[] = [];
  let currentFrame: ParsedFrame | null = null;

  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed.length === 0) continue;
    const lineNum = i + 1;

    if (trimmed.startsWith("BO_ ")) {
      const bo = trimmed.match(BO_LINE_RE);
      if (bo && bo[1] !== undefined && bo[2] !== undefined && bo[3] !== undefined) {
        const decoded = decodeDbcCanId(Number(bo[1]));
        currentFrame = {
          id: decoded.id,
          name: bo[2],
          dlc: Number(bo[3]),
          line: lineNum,
          signals: [],
        };
        frames.push(currentFrame);
      }
      continue;
    }

    if (trimmed.startsWith("SG_ ") && currentFrame !== null) {
      const parsedSig = parseSignalLine(trimmed, lineNum);
      if (parsedSig) {
        currentFrame.signals.push({
          ...parsedSig,
          messageId: currentFrame.id,
          messageName: currentFrame.name,
          dlc: currentFrame.dlc,
        });
      }
    }
  }

  return frames;
}

/**
 * Extracts a map of `{ [signalName]: unit }` for all non-empty unit strings in `SG_` lines.
 */
export function extractDbcSignalUnits(source: string): Record<string, string> {
  const lines = source.split(/\r?\n/);
  const units: Record<string, string> = {};

  for (let i = 0; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (!trimmed.startsWith("SG_ ")) continue;
    const parsed = parseSignalLine(trimmed, i + 1);
    if (parsed && parsed.unit.length > 0) {
      units[parsed.name] = parsed.unit;
    }
  }

  return units;
}

function checkSignalBitwidthRange(sig: DbcSignalSpec, diagnostics: DbcFormalDiagnostic[]): void {
  if (!Number.isInteger(sig.bitLength) || sig.bitLength <= 0) return;
  if (!Number.isFinite(sig.scale) || !Number.isFinite(sig.offset)) return;
  if (!Number.isFinite(sig.min) || !Number.isFinite(sig.max)) return;

  const hasNonTrivialBounds = sig.min < sig.max || sig.min !== 0 || sig.max !== 0;
  if (!hasNonTrivialBounds) return;

  const knownBits = KnownBitsValue.top(sig.bitLength);
  const rawInterval = knownBits.toNumericalInterval(sig.isSigned);
  const end1 = rawInterval.low * sig.scale + sig.offset;
  const end2 = rawInterval.high * sig.scale + sig.offset;
  const physMin = Math.min(end1, end2);
  const physMax = Math.max(end1, end2);
  const tolerance = Math.max(1e-12, Math.abs(sig.scale) * 1e-9, Math.abs(physMax - physMin) * 1e-12);

  if (
    sig.min < physMin - tolerance ||
    sig.max > physMax + tolerance ||
    sig.min > physMax + tolerance ||
    sig.max < physMin - tolerance
  ) {
    const signedLabel = sig.isSigned ? "signed" : "unsigned";
    diagnostics.push({
      code: "DBC_BITWIDTH_OVERFLOW",
      severity: "error",
      line: sig.line,
      message: `Signal '${sig.name}' physical range [${sig.min}|${sig.max}] exceeds ${sig.bitLength}-bit ${signedLabel} representable range [${physMin}|${physMax}].`,
      messageId: sig.messageId,
      signalName: sig.name,
    });
  }
}

function checkFrameSignals(frame: ParsedFrame, diagnostics: DbcFormalDiagnostic[]): void {
  const maxBits = frame.dlc >= 0 ? frame.dlc * 8 : 0;
  const commonBits = new Map<number, string>();
  const muxBranchBits = new Map<number, Map<number, string>>();

  for (const sig of frame.signals) {
    if (!Number.isInteger(sig.bitLength) || sig.bitLength <= 0) {
      diagnostics.push({
        code: "DBC_FRAME_OVERFLOW",
        severity: "error",
        line: sig.line,
        message: `Signal '${sig.name}' in message '${frame.name}' has invalid bit length ${sig.bitLength}.`,
        messageId: frame.id,
        signalName: sig.name,
      });
      continue;
    }

    const positions = getSignalBitPositions(sig.startBit, sig.bitLength, sig.endianness);

    const outOfBoundsBit = frame.dlc < 0 ? 0 : positions.find((bitPos) => bitPos < 0 || bitPos >= maxBits);
    if (outOfBoundsBit !== undefined) {
      diagnostics.push({
        code: "DBC_FRAME_OVERFLOW",
        severity: "error",
        line: sig.line,
        message: `Signal '${sig.name}' in message '${frame.name}' accesses bit ${outOfBoundsBit}, exceeding frame capacity of ${maxBits} bits (DLC=${frame.dlc}).`,
        messageId: frame.id,
        signalName: sig.name,
      });
    }

    let collisionReported = false;
    if (typeof sig.muxIndicator === "number") {
      let branchMap = muxBranchBits.get(sig.muxIndicator);
      if (!branchMap) {
        branchMap = new Map<number, string>();
        muxBranchBits.set(sig.muxIndicator, branchMap);
      }
      for (const bitPos of positions) {
        const collider = commonBits.get(bitPos) ?? branchMap.get(bitPos);
        if (collider !== undefined && !collisionReported) {
          diagnostics.push({
            code: "DBC_SIGNAL_OVERLAP",
            severity: "error",
            line: sig.line,
            message: `Signal '${sig.name}' in message '${frame.name}' (mux m${sig.muxIndicator}) overlaps with '${collider}' at bit ${bitPos}.`,
            messageId: frame.id,
            signalName: sig.name,
          });
          collisionReported = true;
        }
        if (!branchMap.has(bitPos)) {
          branchMap.set(bitPos, sig.name);
        }
      }
    } else {
      for (const bitPos of positions) {
        let collider = commonBits.get(bitPos);
        if (collider === undefined) {
          for (const branchMap of muxBranchBits.values()) {
            const branchHit = branchMap.get(bitPos);
            if (branchHit !== undefined) {
              collider = branchHit;
              break;
            }
          }
        }
        if (collider !== undefined && !collisionReported) {
          diagnostics.push({
            code: "DBC_SIGNAL_OVERLAP",
            severity: "error",
            line: sig.line,
            message: `Signal '${sig.name}' in message '${frame.name}' overlaps with '${collider}' at bit ${bitPos}.`,
            messageId: frame.id,
            signalName: sig.name,
          });
          collisionReported = true;
        }
        if (!commonBits.has(bitPos)) {
          commonBits.set(bitPos, sig.name);
        }
      }
    }

    checkSignalBitwidthRange(sig, diagnostics);
  }
}

/**
 * Formally verifies CAN / CAN-FD DBC signal bit-packing, DLC frame bounds,
 * and physical `[min|max]` bit-width representability via `KnownBitsValue`.
 */
export function verifyDbcFormal(source: string): DbcVerificationResult {
  const frames = parseDbcFrames(source);
  const diagnostics: DbcFormalDiagnostic[] = [];
  let signalsChecked = 0;

  for (const frame of frames) {
    signalsChecked += frame.signals.length;
    checkFrameSignals(frame, diagnostics);
  }

  const signalUnits = extractDbcSignalUnits(source);
  const verified = diagnostics.every((d) => d.severity !== "error");

  return {
    verified,
    messagesChecked: frames.length,
    signalsChecked,
    diagnostics,
    signalUnits,
  };
}
