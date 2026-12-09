// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom parser for SCPI (Standard Commands for Programmable Instruments)
 * and IEEE-488.2 GPIB command sequences.
 */

import { ScpiErrorCode } from "../errors.js";
import type {
  ScpiArgument,
  ScpiCommand,
  ScpiComment,
  ScpiMeasurement,
  ScpiParseDiagnostic,
  ScpiProgram,
  ScpiSetpoint,
  ScpiSpan,
} from "../types.js";

const MNEMONIC_LONG_FORMS: Record<string, string> = {
  SOUR: "SOURCE",
  SOURCE: "SOURCE",
  VOLT: "VOLTAGE",
  VOLTAGE: "VOLTAGE",
  CURR: "CURRENT",
  CURRENT: "CURRENT",
  LIM: "LIMIT",
  LIMIT: "LIMIT",
  FREQ: "FREQUENCY",
  FREQUENCY: "FREQUENCY",
  CONF: "CONFIGURE",
  CONFIGURE: "CONFIGURE",
  MEAS: "MEASURE",
  MEASURE: "MEASURE",
  TRIG: "TRIGGER",
  TRIGGER: "TRIGGER",
  TIM: "TIMEBASE",
  TIMEBASE: "TIMEBASE",
  SCAL: "SCALE",
  SCALE: "SCALE",
  CHAN: "CHANNEL",
  CHANNEL: "CHANNEL",
  LEV: "LEVEL",
  LEVEL: "LEVEL",
  DIG: "DIGITIZE",
  DIGITIZE: "DIGITIZE",
  IMM: "IMMEDIATE",
  IMMEDIATE: "IMMEDIATE",
  OUTP: "OUTPUT",
  OUTPUT: "OUTPUT",
  SYST: "SYSTEM",
  SYSTEM: "SYSTEM",
  ERR: "ERROR",
  ERROR: "ERROR",
  STAT: "STATUS",
  STATUS: "STATUS",
  SENS: "SENSE",
  SENSE: "SENSE",
  INIT: "INITIATE",
  INITIATE: "INITIATE",
  FETC: "FETCH",
  FETCH: "FETCH",
  POS: "POSITIVE",
  POSITIVE: "POSITIVE",
  NEG: "NEGATIVE",
  NEGATIVE: "NEGATIVE",
  SLOP: "SLOPE",
  SLOPE: "SLOPE",
  OFFS: "OFFSET",
  OFFSET: "OFFSET",
  COUP: "COUPLING",
  COUPLING: "COUPLING",
  FUNC: "FUNCTION",
  FUNCTION: "FUNCTION",
  AMPL: "AMPLITUDE",
  AMPLITUDE: "AMPLITUDE",
  RANG: "RANGE",
  RANGE: "RANGE",
  RES: "RESOLUTION",
  RESOLUTION: "RESOLUTION",
  APER: "APERATURE",
  NPLC: "NPLC",
  DEF: "DEFAULT",
  DEFAULT: "DEFAULT",
  MIN: "MINIMUM",
  MINIMUM: "MINIMUM",
  MAX: "MAXIMUM",
  MAXIMUM: "MAXIMUM",
  EXT: "EXTERNAL",
  EXTERNAL: "EXTERNAL",
};

const SETPOINT_ROOTS = new Set(["SOURCE", "CONFIGURE", "TIMEBASE", "TRIGGER", "OUTPUT", "SENSE"]);
const MEASUREMENT_ROOTS = new Set(["MEASURE", "READ", "FETCH", "DIGITIZE", "CONFIGURE"]);

/**
 * Normalizes a single SCPI mnemonic segment (handling channel suffixes like `CHANnel1` -> `CHANNEL1`).
 */
export function normalizeScpiMnemonic(segment: string): string {
  const trimmed = segment.trim();
  if (!trimmed) return "";
  const match = /^([A-Za-z_]+)([0-9]*)$/.exec(trimmed);
  if (!match) return trimmed.toUpperCase();
  const baseUpper = (match[1] ?? "").toUpperCase();
  const suffix = match[2] ?? "";
  const expanded = MNEMONIC_LONG_FORMS[baseUpper] ?? baseUpper;
  return `${expanded}${suffix}`;
}

/**
 * Canonicalizes an IEEE-488.2 or SCPI command header into uppercase long-form representation.
 */
export function canonicalizeScpiHeader(rawHeader: string): string {
  const trimmed = rawHeader.trim();
  if (!trimmed) return "";
  if (trimmed.startsWith("*")) {
    const isQuery = trimmed.endsWith("?");
    const body = (isQuery ? trimmed.slice(1, -1) : trimmed.slice(1)).toUpperCase();
    return `*${body}${isQuery ? "?" : ""}`;
  }
  const isQuery = trimmed.endsWith("?");
  const withoutQuery = isQuery ? trimmed.slice(0, -1) : trimmed;
  const parts = withoutQuery
    .replace(/^:+/, "")
    .split(":")
    .filter((p) => p.length > 0)
    .map((p) => normalizeScpiMnemonic(p));
  return `:${parts.join(":")}${isQuery ? "?" : ""}`;
}

function extractChannelNumber(text: string): number | undefined {
  const m = /^CHAN(?:NEL)?([0-9]+)$/i.exec(text.trim());
  if (!m) return undefined;
  const n = Number.parseInt(m[1] ?? "", 10);
  return Number.isFinite(n) ? n : undefined;
}

function findLineCommentStart(lineText: string): { commentStart: number; unclosedQuote: boolean } {
  let quote: string | null = null;
  for (let i = 0; i < lineText.length; i++) {
    const ch = lineText[i] ?? "";
    if (quote !== null) {
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === "#") {
      return { commentStart: i, unclosedQuote: false };
    }
  }
  return { commentStart: -1, unclosedQuote: quote !== null };
}

interface RawSegment {
  text: string;
  startInLine: number;
  endInLine: number;
  chained: boolean;
}

function splitSemicolonChain(codePart: string): RawSegment[] {
  const segments: RawSegment[] = [];
  let quote: string | null = null;
  let segStart = 0;
  let chained = false;

  for (let i = 0; i <= codePart.length; i++) {
    const atEnd = i === codePart.length;
    const ch = atEnd ? ";" : (codePart[i] ?? "");

    if (!atEnd && quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (!atEnd && (ch === '"' || ch === "'")) {
      quote = ch;
      continue;
    }
    if (atEnd || ch === ";") {
      const slice = codePart.slice(segStart, i);
      const leadingWs = slice.length - slice.trimStart().length;
      const trailingWs = slice.length - slice.trimEnd().length;
      const trimmed = slice.trim();
      if (trimmed.length > 0) {
        segments.push({
          text: trimmed,
          startInLine: segStart + leadingWs,
          endInLine: i - trailingWs,
          chained,
        });
      }
      segStart = i + 1;
      chained = true;
    }
  }
  return segments;
}

function splitArgsRespectingQuotes(argPart: string, baseOffset: number, line: number, baseCol: number): ScpiArgument[] {
  if (!argPart.trim()) return [];
  const args: ScpiArgument[] = [];
  let quote: string | null = null;
  let start = 0;

  for (let i = 0; i <= argPart.length; i++) {
    const atEnd = i === argPart.length;
    const ch = atEnd ? "," : (argPart[i] ?? "");
    if (!atEnd && quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (!atEnd && (ch === '"' || ch === "'")) {
      quote = ch;
      continue;
    }
    if (atEnd || ch === ",") {
      const slice = argPart.slice(start, i);
      const leadingWs = slice.length - slice.trimStart().length;
      const trailingWs = slice.length - slice.trimEnd().length;
      const raw = slice.trim();
      if (raw.length > 0) {
        const argStartOffset = baseOffset + start + leadingWs;
        const argEndOffset = baseOffset + i - trailingWs;
        const span: ScpiSpan = {
          startOffset: argStartOffset,
          endOffset: argEndOffset,
          line,
          col: baseCol + start + leadingWs,
        };
        args.push(classifyArgument(raw, span));
      }
      start = i + 1;
    }
  }
  return args;
}

function classifyArgument(raw: string, span: ScpiSpan): ScpiArgument {
  if ((raw.startsWith('"') && raw.endsWith('"')) || (raw.startsWith("'") && raw.endsWith("'"))) {
    return {
      raw,
      kind: "string",
      span,
    };
  }

  // Numeric with optional unit suffix (e.g. "5.0", "1e-3", "10V", "100MHz", "0.001")
  const numMatch = /^([+-]?(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?)\s*([A-Za-z]+)?$/.exec(raw);
  if (numMatch) {
    const numericValue = Number.parseFloat(numMatch[1] ?? "0");
    const unit = numMatch[2];
    if (unit !== undefined && unit.length > 0) {
      return {
        raw,
        kind: "number",
        numericValue,
        unit,
        span,
      };
    }
    return {
      raw,
      kind: "number",
      numericValue,
      span,
    };
  }

  const chan = extractChannelNumber(raw);
  if (chan !== undefined) {
    return {
      raw,
      kind: "channel",
      channelNumber: chan,
      span,
    };
  }

  return {
    raw,
    kind: "keyword",
    span,
  };
}

function deriveInstrumentName(uri: string): string {
  const normalized = uri.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? "scpi-bench";
  const dotIdx = base.lastIndexOf(".");
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  return stem || "scpi-bench";
}

function isSetpointHeader(segments: string[]): boolean {
  if (segments.length === 0) return false;
  const first = segments[0] ?? "";
  if (SETPOINT_ROOTS.has(first)) return true;
  if (/^CHANNEL[0-9]*$/.test(first)) return true;
  return false;
}

function isMeasurementHeader(segments: string[]): boolean {
  if (segments.length === 0) return false;
  const first = segments[0] ?? "";
  return MEASUREMENT_ROOTS.has(first);
}

/**
 * Parses a SCPI / IEEE-488.2 GPIB command script into a structured `ScpiProgram`.
 */
export function parseScpi(text: string, uri: string = "sample.scpi"): ScpiProgram {
  const commands: ScpiCommand[] = [];
  const setpoints: ScpiSetpoint[] = [];
  const measurements: ScpiMeasurement[] = [];
  const comments: ScpiComment[] = [];
  const parseDiagnostics: ScpiParseDiagnostic[] = [];

  const lineRegex = /[^\r\n]*(?:\r?\n|$)/g;
  let lineNum = 0;
  let previousSubsystemPrefix: string[] = [];

  for (const match of text.matchAll(lineRegex)) {
    const fullLine = match[0];
    if (fullLine.length === 0 && (match.index ?? 0) >= text.length) {
      break;
    }
    lineNum++;
    const lineOffset = match.index ?? 0;
    const rawLine = fullLine.replace(/\r?\n$/, "");

    if (rawLine.trim().length === 0) {
      continue;
    }

    const { commentStart, unclosedQuote } = findLineCommentStart(rawLine);
    if (unclosedQuote) {
      parseDiagnostics.push({
        code: ScpiErrorCode.UNCLOSED_STRING.id,
        message: ScpiErrorCode.UNCLOSED_STRING.message(lineNum),
        severity: ScpiErrorCode.UNCLOSED_STRING.severity,
        span: {
          startOffset: lineOffset,
          endOffset: lineOffset + rawLine.length,
          line: lineNum,
          col: 1,
        },
      });
    }

    const codePart = commentStart >= 0 ? rawLine.slice(0, commentStart) : rawLine;
    if (commentStart >= 0) {
      const commentText = rawLine.slice(commentStart);
      comments.push({
        text: commentText,
        span: {
          startOffset: lineOffset + commentStart,
          endOffset: lineOffset + rawLine.length,
          line: lineNum,
          col: commentStart + 1,
        },
      });
    }

    const segments = splitSemicolonChain(codePart);
    for (const seg of segments) {
      const segStartOffset = lineOffset + seg.startInLine;
      const segEndOffset = lineOffset + seg.endInLine;
      const segCol = seg.startInLine + 1;
      const segSpan: ScpiSpan = {
        startOffset: segStartOffset,
        endOffset: segEndOffset,
        line: lineNum,
        col: segCol,
      };

      const wsMatch = /^(\S+)(?:\s+([\s\S]*))?$/.exec(seg.text);
      if (!wsMatch) {
        continue;
      }

      const rawHeader = wsMatch[1] ?? "";
      const rawArgsStr = wsMatch[2] ?? "";
      const argsOffsetDelta = rawArgsStr.length > 0 ? seg.text.indexOf(rawArgsStr, rawHeader.length) : 0;

      if (rawHeader.startsWith("*")) {
        if (!/^\*[A-Za-z][A-Za-z0-9_]*\??$/.test(rawHeader)) {
          parseDiagnostics.push({
            code: ScpiErrorCode.SYNTAX_ERROR.id,
            message: ScpiErrorCode.SYNTAX_ERROR.message(`invalid IEEE-488.2 header '${rawHeader}'`),
            severity: ScpiErrorCode.SYNTAX_ERROR.severity,
            span: segSpan,
          });
          continue;
        }
        const canonicalHeader = canonicalizeScpiHeader(rawHeader);
        const isQuery = rawHeader.endsWith("?");
        const args = splitArgsRespectingQuotes(
          rawArgsStr,
          segStartOffset + argsOffsetDelta,
          lineNum,
          segCol + argsOffsetDelta,
        );
        commands.push({
          kind: "common",
          rawHeader,
          canonicalHeader,
          segments: [canonicalHeader],
          isQuery,
          isRooted: false,
          args,
          chained: seg.chained,
          span: segSpan,
        });
        continue;
      }

      if (!/^:?[A-Za-z][A-Za-z0-9_]*(?::+[A-Za-z0-9_]+)*:*\??$/.test(rawHeader)) {
        parseDiagnostics.push({
          code: ScpiErrorCode.SYNTAX_ERROR.id,
          message: ScpiErrorCode.SYNTAX_ERROR.message(`unexpected token '${rawHeader}'`),
          severity: ScpiErrorCode.SYNTAX_ERROR.severity,
          span: segSpan,
        });
        continue;
      }

      const isRooted = rawHeader.startsWith(":");
      const isQuery = rawHeader.endsWith("?");
      const stripped = (isQuery ? rawHeader.slice(0, -1) : rawHeader).replace(/^:+/, "");
      const localParts = stripped.split(":").map((p) => normalizeScpiMnemonic(p));

      let fullSegments = localParts;
      if (seg.chained && !isRooted && previousSubsystemPrefix.length > 0) {
        fullSegments = [...previousSubsystemPrefix, ...localParts];
      }

      if (fullSegments.length > 1) {
        previousSubsystemPrefix = fullSegments.slice(0, -1);
      } else if (isRooted) {
        previousSubsystemPrefix = [];
      }

      const canonicalHeader = `:${fullSegments.join(":")}${isQuery ? "?" : ""}`;
      const args = splitArgsRespectingQuotes(
        rawArgsStr,
        segStartOffset + argsOffsetDelta,
        lineNum,
        segCol + argsOffsetDelta,
      );

      const cmd: ScpiCommand = {
        kind: "subsystem",
        rawHeader,
        canonicalHeader,
        segments: fullSegments,
        isQuery,
        isRooted,
        args,
        chained: seg.chained,
        span: segSpan,
      };
      commands.push(cmd);

      const channelFromHeader = fullSegments.map((s) => extractChannelNumber(s)).find((n) => n !== undefined);

      if (!isQuery && isSetpointHeader(fullSegments)) {
        const baseParam = fullSegments.map((s) => s.toLowerCase()).join("_");
        const firstSeg = fullSegments[0] ?? "";
        if (firstSeg === "CONFIGURE" && args.length >= 2 && args[0]?.kind === "number" && args[1]?.kind === "number") {
          setpoints.push({
            id: `${baseParam}_range`,
            header: canonicalHeader,
            parameterName: `${baseParam}_range`,
            value: args[0].numericValue,
            ...(args[0].unit !== undefined ? { unit: args[0].unit } : {}),
            ...(channelFromHeader !== undefined ? { channel: channelFromHeader } : {}),
            span: segSpan,
          });
          setpoints.push({
            id: `${baseParam}_resolution`,
            header: canonicalHeader,
            parameterName: `${baseParam}_resolution`,
            value: args[1].numericValue,
            ...(args[1].unit !== undefined ? { unit: args[1].unit } : {}),
            ...(channelFromHeader !== undefined ? { channel: channelFromHeader } : {}),
            span: segSpan,
          });
        } else if (args.length > 0) {
          const arg0 = args[0]!;
          setpoints.push({
            id: baseParam,
            header: canonicalHeader,
            parameterName: baseParam,
            ...(arg0.numericValue !== undefined ? { value: arg0.numericValue } : {}),
            ...(arg0.kind === "keyword" || arg0.kind === "string" ? { keywordValue: arg0.raw.toUpperCase() } : {}),
            ...(arg0.unit !== undefined ? { unit: arg0.unit } : {}),
            ...(channelFromHeader !== undefined ? { channel: channelFromHeader } : {}),
            span: segSpan,
          });
        }
      }

      if (isMeasurementHeader(fullSegments)) {
        const argChannel = args.find((a) => a.channelNumber !== undefined)?.channelNumber;
        const channel = channelFromHeader ?? argChannel;
        const quantityParts = fullSegments.slice(1);
        const quantity = quantityParts.length > 0 ? quantityParts.join("_") : (fullSegments[0] ?? "MEASUREMENT");
        measurements.push({
          id: `${fullSegments.map((s) => s.toLowerCase()).join("_")}_${measurements.length + 1}`,
          header: canonicalHeader,
          quantity,
          ...(channel !== undefined ? { channel } : {}),
          args,
          span: segSpan,
        });
      }
    }
  }

  return {
    uri,
    instrumentName: deriveInstrumentName(uri),
    commands,
    setpoints,
    measurements,
    comments,
    parseDiagnostics,
    lineCount: Math.max(1, lineNum),
  };
}
