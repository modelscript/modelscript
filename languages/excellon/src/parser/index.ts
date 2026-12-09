// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom parser for Excellon NC Drill files (.drl, .xln, .exc).
 */

import type {
  ExcellonBoundingBox,
  ExcellonComment,
  ExcellonCoordMode,
  ExcellonDrillHit,
  ExcellonParseDiagnostic,
  ExcellonProgram,
  ExcellonSlot,
  ExcellonSpan,
  ExcellonStatement,
  ExcellonToolDef,
  ExcellonUnit,
  ExcellonZeroSuppression,
} from "../types.js";

const MM_PER_INCH = 25.4;

function extractProgramName(uri: string): string {
  const slashIdx = Math.max(uri.lastIndexOf("/"), uri.lastIndexOf("\\"));
  const base = slashIdx >= 0 ? uri.slice(slashIdx + 1) : uri;
  const dotIdx = base.lastIndexOf(".");
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  return stem.length > 0 ? stem : "sample";
}

function toMm(value: number, unit: ExcellonUnit): number {
  return unit === "INCH" ? value * MM_PER_INCH : value;
}

function formatToolName(toolNumber: number): string {
  return `T${String(toolNumber).padStart(2, "0")}`;
}

/**
 * Decodes an Excellon coordinate token value (without leading X/Y) into native units.
 *
 * Supports explicit decimal points (`1.25`), trailing-zero preservation (`TZ`: 2.4 INCH / 3.3 METRIC),
 * and leading-zero preservation (`LZ`: right-padded to 6 total digits).
 */
export function decodeExcellonCoordinate(
  raw: string,
  unit: ExcellonUnit,
  zeroSuppression: ExcellonZeroSuppression,
): number {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return 0;

  if (trimmed.includes(".")) {
    const parsed = Number.parseFloat(trimmed);
    return Number.isFinite(parsed) ? parsed : 0;
  }

  let sign = 1;
  let digits = trimmed;
  if (digits.startsWith("-")) {
    sign = -1;
    digits = digits.slice(1);
  } else if (digits.startsWith("+")) {
    digits = digits.slice(1);
  }

  const decimalDigits = unit === "INCH" ? 4 : 3;
  const totalDigits = 6;

  if (zeroSuppression === "LZ" && digits.length < totalDigits) {
    digits = digits.padEnd(totalDigits, "0");
  }

  const intVal = Number.parseInt(digits, 10);
  if (!Number.isFinite(intVal)) return 0;
  return sign * (intVal / 10 ** decimalDigits);
}

function parseSlotOrHitCoords(
  xToken: string | undefined,
  yToken: string | undefined,
  prevX: number,
  prevY: number,
  unit: ExcellonUnit,
  zeroSuppression: ExcellonZeroSuppression,
  coordMode: ExcellonCoordMode,
): { x: number; y: number; rawX?: string | undefined; rawY?: string | undefined } {
  const rawX = xToken ? xToken.slice(1) : undefined;
  const rawY = yToken ? yToken.slice(1) : undefined;

  let x = prevX;
  let y = prevY;

  if (rawX !== undefined) {
    const decodedX = decodeExcellonCoordinate(rawX, unit, zeroSuppression);
    x = coordMode === "INCREMENTAL" ? prevX + decodedX : decodedX;
  }
  if (rawY !== undefined) {
    const decodedY = decodeExcellonCoordinate(rawY, unit, zeroSuppression);
    y = coordMode === "INCREMENTAL" ? prevY + decodedY : decodedY;
  }

  return { x, y, rawX, rawY };
}

/**
 * Parses an Excellon NC Drill source string into an {@link ExcellonProgram}.
 */
export function parseExcellon(text: string, uri: string = "sample.drl"): ExcellonProgram {
  const name = extractProgramName(uri);
  const tools = new Map<number, ExcellonToolDef>();
  const toolDefinitions: ExcellonToolDef[] = [];
  const hits: ExcellonDrillHit[] = [];
  const slots: ExcellonSlot[] = [];
  const statements: ExcellonStatement[] = [];
  const comments: ExcellonComment[] = [];
  const parseDiagnostics: ExcellonParseDiagnostic[] = [];

  let hasHeaderStart = false;
  let hasHeaderEnd = false;
  let hasProgramEnd = false;
  let unit: ExcellonUnit | null = null;
  let zeroSuppression: ExcellonZeroSuppression = "TZ";
  let coordMode: ExcellonCoordMode = "ABSOLUTE";
  let fmatVersion: number | null = null;
  let activeTool = 0;
  let currentX = 0;
  let currentY = 0;

  const lines = text.split(/\r?\n/);
  let offset = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const lineNum = i + 1;
    const lineStart = offset;
    const lineLen = rawLine.length;
    const newlineLen = text.slice(lineStart + lineLen).startsWith("\r\n")
      ? 2
      : text[lineStart + lineLen] === "\n"
        ? 1
        : 0;
    offset += lineLen + newlineLen;

    if (rawLine.trim().length === 0) {
      continue;
    }

    // Separate optional semicolon comment
    const semiIdx = rawLine.indexOf(";");
    const codePart = semiIdx >= 0 ? rawLine.slice(0, semiIdx) : rawLine;
    if (semiIdx >= 0) {
      const commentText = rawLine.slice(semiIdx + 1).trim();
      const commentSpan: ExcellonSpan = {
        startOffset: lineStart + semiIdx,
        endOffset: lineStart + lineLen,
        line: lineNum,
        col: semiIdx + 1,
        endLine: lineNum,
        endCol: lineLen + 1,
      };
      comments.push({ text: commentText, span: commentSpan });
      statements.push({ kind: "comment", text: commentText, span: commentSpan });
    }

    const trimmedCode = codePart.trim();
    if (trimmedCode.length === 0) {
      continue;
    }

    const leadingWs = codePart.search(/\S/);
    const startCol = (leadingWs >= 0 ? leadingWs : 0) + 1;
    const startOffset = lineStart + (leadingWs >= 0 ? leadingWs : 0);
    const endOffset = startOffset + trimmedCode.length;
    const span: ExcellonSpan = {
      startOffset,
      endOffset,
      line: lineNum,
      col: startCol,
      endLine: lineNum,
      endCol: startCol + trimmedCode.length,
    };

    const upper = trimmedCode.toUpperCase();
    const effectiveUnit: ExcellonUnit = unit ?? "INCH";

    // 1. M48 Header Start
    if (upper === "M48") {
      hasHeaderStart = true;
      statements.push({ kind: "header_start", code: "M48", span });
      continue;
    }

    // 2. Unit & Zero Suppression: INCH[,TZ|LZ] | METRIC[,TZ|LZ]
    const unitMatch = /^(INCH|METRIC)(?:,(TZ|LZ|0+\.0+))?$/.exec(upper);
    if (unitMatch) {
      const parsedUnit: ExcellonUnit = unitMatch[1] === "METRIC" ? "METRIC" : "INCH";
      unit = parsedUnit;
      const zsToken = unitMatch[2];
      if (zsToken === "LZ") {
        zeroSuppression = "LZ";
      } else if (zsToken === "TZ") {
        zeroSuppression = "TZ";
      } else if (zsToken !== undefined) {
        zeroSuppression = "NONE";
      }
      statements.push({ kind: "unit", unit: parsedUnit, zeroSuppression, span });
      continue;
    }

    // 3. FMAT,1 | FMAT,2
    const fmatMatch = /^FMAT,(\d+)$/.exec(upper);
    if (fmatMatch) {
      const ver = Number.parseInt(fmatMatch[1] ?? "2", 10);
      fmatVersion = ver;
      statements.push({ kind: "fmat", version: ver, span });
      continue;
    }

    // 4. Header End (% or M95)
    if (upper === "%" || upper === "M95") {
      hasHeaderEnd = true;
      statements.push({ kind: "header_end", code: upper === "M95" ? "M95" : "%", span });
      continue;
    }

    // 5. M71 / M72 unit mode
    if (upper === "M71" || upper === "M72") {
      unit = upper === "M71" ? "METRIC" : "INCH";
      statements.push({ kind: "mode", code: upper, mode: unit, span });
      continue;
    }

    // 6. G90 / G91 coordinate mode
    if (upper === "G90" || upper === "G91") {
      coordMode = upper === "G91" ? "INCREMENTAL" : "ABSOLUTE";
      statements.push({ kind: "mode", code: upper, mode: coordMode, span });
      continue;
    }

    // 7. Other G-code modal directives (G05 drill, G00-G03 route, G84 circle)
    if (/^G(?:00|01|02|03|05|84)$/.test(upper)) {
      statements.push({ kind: "mode", code: upper, mode: upper, span });
      continue;
    }

    // 8. Program End (M30, M02, M01, M00)
    if (/^M(?:30|02|01|00)$/.test(upper)) {
      hasProgramEnd = true;
      statements.push({ kind: "program_end", code: upper, span });
      continue;
    }

    // 9. Tool definition: T01C0.015 (with optional F/S parameters)
    const toolDefMatch = /^T(\d+)(?:[FS]\d+(?:\.\d+)?)*C([+-]?\d+(?:\.\d+)?)(?:[FS]\d+(?:\.\d+)?)*$/.exec(upper);
    if (toolDefMatch) {
      const toolNumber = Number.parseInt(toolDefMatch[1] ?? "0", 10);
      const diameter = Number.parseFloat(toolDefMatch[2] ?? "0");
      const feedMatch = /F(\d+(?:\.\d+)?)/.exec(upper);
      const speedMatch = /S(\d+(?:\.\d+)?)/.exec(upper);
      const toolName = formatToolName(toolNumber);
      const toolDef: ExcellonToolDef = {
        toolNumber,
        name: toolName,
        diameter,
        diameterMm: toMm(diameter, effectiveUnit),
        ...(feedMatch ? { feedRate: Number.parseFloat(feedMatch[1] ?? "0") } : {}),
        ...(speedMatch ? { spindleSpeed: Number.parseFloat(speedMatch[1] ?? "0") } : {}),
        span,
      };
      toolDefinitions.push(toolDef);
      if (!tools.has(toolNumber)) {
        tools.set(toolNumber, toolDef);
      }
      statements.push({ kind: "tool_def", tool: toolDef, span });
      continue;
    }

    // 10. Tool selection: T01
    const toolSelectMatch = /^T(\d+)$/.exec(upper);
    if (toolSelectMatch) {
      const toolNumber = Number.parseInt(toolSelectMatch[1] ?? "0", 10);
      activeTool = toolNumber;
      statements.push({
        kind: "tool_select",
        toolNumber,
        name: formatToolName(toolNumber),
        span,
      });
      continue;
    }

    // 11. Canned slot command: X05000Y05000G85X05000Y08000 (or with whitespace around G85)
    const slotMatch =
      /^(?:G0[01235])?\s*(X[+-]?\d+(?:\.\d+)?)?(Y[+-]?\d+(?:\.\d+)?)?\s*G85\s*(X[+-]?\d+(?:\.\d+)?)?(Y[+-]?\d+(?:\.\d+)?)?$/.exec(
        upper,
      );
    if (slotMatch && (slotMatch[1] || slotMatch[2] || slotMatch[3] || slotMatch[4])) {
      const startCoords = parseSlotOrHitCoords(
        slotMatch[1],
        slotMatch[2],
        currentX,
        currentY,
        effectiveUnit,
        zeroSuppression,
        coordMode,
      );
      const endCoords = parseSlotOrHitCoords(
        slotMatch[3],
        slotMatch[4],
        startCoords.x,
        startCoords.y,
        effectiveUnit,
        zeroSuppression,
        coordMode,
      );
      currentX = endCoords.x;
      currentY = endCoords.y;

      const startXMm = toMm(startCoords.x, effectiveUnit);
      const startYMm = toMm(startCoords.y, effectiveUnit);
      const endXMm = toMm(endCoords.x, effectiveUnit);
      const endYMm = toMm(endCoords.y, effectiveUnit);
      const slot: ExcellonSlot = {
        kind: "slot",
        toolNumber: activeTool,
        startX: startCoords.x,
        startY: startCoords.y,
        endX: endCoords.x,
        endY: endCoords.y,
        startXMm,
        startYMm,
        endXMm,
        endYMm,
        lengthMm: Math.hypot(endXMm - startXMm, endYMm - startYMm),
        span,
      };
      slots.push(slot);
      statements.push({ kind: "slot", slot, span });
      continue;
    }

    // 12. Drill hit coordinate record: X01250Y02500 / X... / Y...
    const hitMatch = /^(?:G05)?(X[+-]?\d+(?:\.\d+)?)?(Y[+-]?\d+(?:\.\d+)?)?$/.exec(upper);
    if (hitMatch && (hitMatch[1] || hitMatch[2])) {
      const coords = parseSlotOrHitCoords(
        hitMatch[1],
        hitMatch[2],
        currentX,
        currentY,
        effectiveUnit,
        zeroSuppression,
        coordMode,
      );
      currentX = coords.x;
      currentY = coords.y;

      const hit: ExcellonDrillHit = {
        kind: "hit",
        toolNumber: activeTool,
        x: coords.x,
        y: coords.y,
        xMm: toMm(coords.x, effectiveUnit),
        yMm: toMm(coords.y, effectiveUnit),
        ...(coords.rawX !== undefined ? { rawX: coords.rawX } : {}),
        ...(coords.rawY !== undefined ? { rawY: coords.rawY } : {}),
        span,
      };
      hits.push(hit);
      statements.push({ kind: "drill_hit", hit, span });
      continue;
    }

    // 13. Unrecognized command
    parseDiagnostics.push({
      message: `Unrecognized Excellon record '${trimmedCode}'`,
      raw: trimmedCode,
      span,
    });
  }

  // Compute bounding box in mm
  let minXMm = Number.POSITIVE_INFINITY;
  let minYMm = Number.POSITIVE_INFINITY;
  let maxXMm = Number.NEGATIVE_INFINITY;
  let maxYMm = Number.NEGATIVE_INFINITY;

  const includePoint = (xMm: number, yMm: number): void => {
    if (xMm < minXMm) minXMm = xMm;
    if (yMm < minYMm) minYMm = yMm;
    if (xMm > maxXMm) maxXMm = xMm;
    if (yMm > maxYMm) maxYMm = yMm;
  };

  for (const h of hits) {
    includePoint(h.xMm, h.yMm);
  }
  for (const s of slots) {
    includePoint(s.startXMm, s.startYMm);
    includePoint(s.endXMm, s.endYMm);
  }

  const boundingBox: ExcellonBoundingBox =
    minXMm === Number.POSITIVE_INFINITY
      ? { minXMm: 0, minYMm: 0, maxXMm: 0, maxYMm: 0, widthMm: 0, heightMm: 0 }
      : {
          minXMm,
          minYMm,
          maxXMm,
          maxYMm,
          widthMm: maxXMm - minXMm,
          heightMm: maxYMm - minYMm,
        };

  const endLine = Math.max(1, lines.length);
  const lastLineText = lines[endLine - 1] ?? "";

  return {
    name,
    uri,
    hasHeaderStart,
    hasHeaderEnd,
    hasProgramEnd,
    unit,
    zeroSuppression,
    coordMode,
    fmatVersion,
    tools,
    toolDefinitions,
    hits,
    slots,
    statements,
    comments,
    boundingBox,
    parseDiagnostics,
    span: {
      startOffset: 0,
      endOffset: text.length,
      line: 1,
      col: 1,
      endLine,
      endCol: lastLineText.length + 1,
    },
  };
}
