// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom parser for UC Berkeley SAP IV / SAP2000 structural FEA input decks
 * (`.s2k`, `.sap`, `.sap4`).
 */

import { SapErrorCode } from "../errors.js";
import type {
  SapClassicCard,
  SapComment,
  SapControlInfo,
  SapField,
  SapFrameElement,
  SapJoint,
  SapJointRestraints,
  SapLoadPattern,
  SapMaterial,
  SapNodalLoad,
  SapParseDiagnostic,
  SapProgram,
  SapSpan,
  SapTableBlock,
  SapTableRow,
} from "../types.js";

const CLASSIC_CARD_KEYWORDS = new Set([
  "HEADING",
  "TITLE",
  "MASTER",
  "JOINTS",
  "FRAME",
  "TRUSS",
  "MATERIAL",
  "LOADS",
  "STOP",
  "END",
]);

function makeSpan(
  startOffset: number,
  endOffset: number,
  line: number,
  col: number,
  endLine?: number,
  endCol?: number,
): SapSpan {
  return {
    startOffset,
    endOffset,
    line,
    col,
    ...(endLine !== undefined ? { endLine } : {}),
    ...(endCol !== undefined ? { endCol } : {}),
  };
}

function splitLinesWithOffsets(text: string): Array<{
  raw: string;
  line: number;
  startOffset: number;
  endOffset: number;
}> {
  const result: Array<{ raw: string; line: number; startOffset: number; endOffset: number }> = [];
  let idx = 0;
  let lineNum = 1;
  while (idx <= text.length) {
    const nlIdx = text.indexOf("\n", idx);
    if (nlIdx === -1) {
      const raw = text.slice(idx).replace(/\r$/, "");
      result.push({ raw, line: lineNum, startOffset: idx, endOffset: idx + raw.length });
      break;
    }
    const raw = text.slice(idx, nlIdx).replace(/\r$/, "");
    result.push({ raw, line: lineNum, startOffset: idx, endOffset: idx + raw.length });
    idx = nlIdx + 1;
    lineNum++;
    if (idx === text.length) {
      break;
    }
  }
  return result;
}

function stripInlineComment(line: string): { code: string; commentStart: number | null } {
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i] ?? "";
    if (ch === '"') {
      inQuotes = !inQuotes;
    } else if (ch === "$" && !inQuotes) {
      return { code: line.slice(0, i), commentStart: i };
    }
  }
  return { code: line, commentStart: null };
}

function parseScalarValue(
  rawToken: string,
  isQuoted: boolean,
): { value: string | number | boolean; isNumber: boolean } {
  if (isQuoted) {
    return { value: rawToken, isNumber: false };
  }
  const normalizedNum = rawToken.replace(/([0-9])[Dd]([+-]?[0-9]+)/, "$1E$2");
  if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][+-]?\d+)?$/.test(normalizedNum)) {
    const num = Number(normalizedNum);
    if (Number.isFinite(num)) {
      return { value: num, isNumber: true };
    }
  }
  const upper = rawToken.toUpperCase();
  if (upper === "YES" || upper === "TRUE") {
    return { value: true, isNumber: false };
  }
  if (upper === "NO" || upper === "FALSE") {
    return { value: false, isNumber: false };
  }
  return { value: rawToken, isNumber: false };
}

interface ParsedFieldsResult {
  fields: SapField[];
  diagnostics: SapParseDiagnostic[];
}

function parseKeyValueTokens(text: string, baseOffset: number, lineNum: number, baseCol: number): ParsedFieldsResult {
  const fields: SapField[] = [];
  const diagnostics: SapParseDiagnostic[] = [];
  let i = 0;

  while (i < text.length) {
    while (i < text.length && /\s/.test(text[i] ?? "")) {
      i++;
    }
    if (i >= text.length) break;

    if (text[i] === "_" && (i + 1 >= text.length || /\s/.test(text[i + 1] ?? ""))) {
      i++;
      continue;
    }

    const tokenStart = i;
    while (i < text.length && !/\s/.test(text[i] ?? "") && text[i] !== "=") {
      i++;
    }
    const key = text.slice(tokenStart, i);

    if (i >= text.length || text[i] !== "=") {
      // Unexpected standalone token inside a table row
      while (i < text.length && !/\s/.test(text[i] ?? "")) {
        i++;
      }
      const badToken = text.slice(tokenStart, i);
      diagnostics.push({
        code: SapErrorCode.SYNTAX_ERROR.id,
        rule: SapErrorCode.SYNTAX_ERROR.rule,
        severity: SapErrorCode.SYNTAX_ERROR.severity,
        message: SapErrorCode.SYNTAX_ERROR.message(`Expected 'Key=Value' field assignment near '${badToken}'`),
        span: makeSpan(baseOffset + tokenStart, baseOffset + i, lineNum, baseCol + tokenStart),
      });
      continue;
    }

    // Consume '='
    i++;
    if (i >= text.length || /\s/.test(text[i] ?? "")) {
      diagnostics.push({
        code: SapErrorCode.SYNTAX_ERROR.id,
        rule: SapErrorCode.SYNTAX_ERROR.rule,
        severity: SapErrorCode.SYNTAX_ERROR.severity,
        message: SapErrorCode.SYNTAX_ERROR.message(`Missing value after '${key}='`),
        span: makeSpan(baseOffset + tokenStart, baseOffset + i, lineNum, baseCol + tokenStart),
      });
      continue;
    }

    let rawVal = "";
    let isQuoted = false;
    let valEnd = i;

    if (text[i] === '"') {
      isQuoted = true;
      i++; // skip opening quote
      const strStart = i;
      while (i < text.length && text[i] !== '"') {
        i++;
      }
      if (i >= text.length) {
        rawVal = text.slice(strStart, i);
        valEnd = i;
        diagnostics.push({
          code: SapErrorCode.UNTERMINATED_STRING.id,
          rule: SapErrorCode.UNTERMINATED_STRING.rule,
          severity: SapErrorCode.UNTERMINATED_STRING.severity,
          message: SapErrorCode.UNTERMINATED_STRING.message(`Field '${key}' has an unclosed string literal`),
          span: makeSpan(baseOffset + tokenStart, baseOffset + valEnd, lineNum, baseCol + tokenStart),
        });
      } else {
        rawVal = text.slice(strStart, i);
        i++; // skip closing quote
        valEnd = i;
      }
    } else {
      const valStart = i;
      while (i < text.length && !/\s/.test(text[i] ?? "")) {
        i++;
      }
      rawVal = text.slice(valStart, i);
      valEnd = i;
    }

    const parsed = parseScalarValue(rawVal, isQuoted);
    fields.push({
      key,
      raw: isQuoted ? `"${rawVal}"` : rawVal,
      value: parsed.value,
      isNumber: parsed.isNumber,
      isQuoted,
      span: makeSpan(baseOffset + tokenStart, baseOffset + valEnd, lineNum, baseCol + tokenStart),
    });
  }

  return { fields, diagnostics };
}

function getField(row: SapTableRow, ...candidates: string[]): SapField | undefined {
  for (const name of candidates) {
    const direct = row.fields[name];
    if (direct !== undefined) return direct;
    const lower = name.toLowerCase();
    for (const f of row.orderedFields) {
      if (f.key.toLowerCase() === lower) {
        return f;
      }
    }
  }
  return undefined;
}

function getStringField(row: SapTableRow, ...candidates: string[]): string | undefined {
  const f = getField(row, ...candidates);
  if (!f) return undefined;
  return String(f.value);
}

function getNumberField(row: SapTableRow, ...candidates: string[]): number | undefined {
  const f = getField(row, ...candidates);
  if (!f) return undefined;
  if (typeof f.value === "number") return f.value;
  const n = Number(f.value);
  return Number.isFinite(n) ? n : undefined;
}

function getBoolField(row: SapTableRow, ...candidates: string[]): boolean | undefined {
  const f = getField(row, ...candidates);
  if (!f) return undefined;
  if (typeof f.value === "boolean") return f.value;
  const upper = String(f.value).toUpperCase();
  if (upper === "YES" || upper === "TRUE" || upper === "1") return true;
  if (upper === "NO" || upper === "FALSE" || upper === "0") return false;
  return undefined;
}

function populateSemanticsFromRow(
  row: SapTableRow,
  control: SapControlInfo,
  joints: SapJoint[],
  jointById: Map<string, SapJoint>,
  frames: SapFrameElement[],
  frameById: Map<string, SapFrameElement>,
  materials: SapMaterial[],
  materialByName: Map<string, SapMaterial>,
  loadPatterns: SapLoadPattern[],
  nodalLoads: SapNodalLoad[],
): void {
  const upperTable = row.tableName.trim().toUpperCase();

  if (upperTable === "PROGRAM CONTROL") {
    const prog = getStringField(row, "ProgramName");
    const ver = getStringField(row, "Version");
    const units = getStringField(row, "CurrUnits");
    if (prog !== undefined) control.programName = prog;
    if (ver !== undefined) control.version = ver;
    if (units !== undefined) control.currUnits = units;
    return;
  }

  if (upperTable === "JOINT COORDINATES") {
    const id = getStringField(row, "Joint");
    if (id !== undefined) {
      const x = getNumberField(row, "XorR", "X") ?? 0;
      const y = getNumberField(row, "Y") ?? 0;
      const z = getNumberField(row, "Z") ?? 0;
      const coordSys = getStringField(row, "CoordSys");
      const coordType = getStringField(row, "CoordType");
      const joint: SapJoint = {
        id,
        x,
        y,
        z,
        ...(coordSys !== undefined ? { coordSys } : {}),
        ...(coordType !== undefined ? { coordType } : {}),
        span: row.span,
      };
      joints.push(joint);
      if (!jointById.has(id)) {
        jointById.set(id, joint);
      }
    }
    return;
  }

  if (upperTable === "JOINT RESTRAINT ASSIGNMENTS") {
    const id = getStringField(row, "Joint");
    if (id !== undefined) {
      const restraints: SapJointRestraints = {
        u1: getBoolField(row, "U1") ?? false,
        u2: getBoolField(row, "U2") ?? false,
        u3: getBoolField(row, "U3") ?? false,
        r1: getBoolField(row, "R1") ?? false,
        r2: getBoolField(row, "R2") ?? false,
        r3: getBoolField(row, "R3") ?? false,
      };
      const existing = jointById.get(id);
      if (existing) {
        existing.restraints = restraints;
      }
    }
    return;
  }

  if (upperTable === "CONNECTIVITY - FRAME") {
    const id = getStringField(row, "Frame");
    const jointI = getStringField(row, "JointI");
    const jointJ = getStringField(row, "JointJ");
    if (id !== undefined && jointI !== undefined && jointJ !== undefined) {
      const isCurved = getBoolField(row, "IsCurved");
      const frame: SapFrameElement = {
        id,
        jointI,
        jointJ,
        ...(isCurved !== undefined ? { isCurved } : {}),
        span: row.span,
      };
      frames.push(frame);
      if (!frameById.has(id)) {
        frameById.set(id, frame);
      }
    }
    return;
  }

  if (upperTable === "FRAME SECTION ASSIGNMENTS") {
    const id = getStringField(row, "Frame");
    const section = getStringField(row, "AnalSect", "SectionName");
    if (id !== undefined && section !== undefined) {
      const existing = frameById.get(id);
      if (existing) {
        existing.section = section;
      }
    }
    return;
  }

  if (upperTable.startsWith("MATERIAL PROPERTIES")) {
    const name = getStringField(row, "Material");
    if (name !== undefined) {
      const type = getStringField(row, "Type");
      const e1 = getNumberField(row, "E1", "E");
      const g12 = getNumberField(row, "G12", "G");
      const u12 = getNumberField(row, "U12", "Nu");
      const a1 = getNumberField(row, "A1");
      const unitWeight = getNumberField(row, "UnitWeight");
      const unitMass = getNumberField(row, "UnitMass");

      const existing = materialByName.get(name);
      if (existing && e1 === undefined && type !== undefined) {
        // Merge general metadata (table 01) with mechanical properties (table 02)
        existing.type = type;
      } else {
        const mat: SapMaterial = {
          name,
          e1: e1 ?? 0,
          ...(type !== undefined ? { type } : {}),
          ...(g12 !== undefined ? { g12 } : {}),
          ...(u12 !== undefined ? { u12 } : {}),
          ...(a1 !== undefined ? { a1 } : {}),
          ...(unitWeight !== undefined ? { unitWeight } : {}),
          ...(unitMass !== undefined ? { unitMass } : {}),
          span: row.span,
        };
        if (existing && existing.e1 === 0 && e1 !== undefined) {
          existing.e1 = e1;
          if (g12 !== undefined) existing.g12 = g12;
          if (u12 !== undefined) existing.u12 = u12;
          if (a1 !== undefined) existing.a1 = a1;
          if (unitWeight !== undefined) existing.unitWeight = unitWeight;
          if (unitMass !== undefined) existing.unitMass = unitMass;
          existing.span = row.span;
        } else {
          materials.push(mat);
          if (!materialByName.has(name)) {
            materialByName.set(name, mat);
          }
        }
      }
    }
    return;
  }

  if (upperTable === "LOAD PATTERNS" || upperTable === "LOAD CASE DEFINITIONS") {
    const name = getStringField(row, "LoadPat", "LoadCase");
    if (name !== undefined) {
      const designType = getStringField(row, "DesignType");
      const selfWtMultiplier = getNumberField(row, "SelfWtMultiplier");
      loadPatterns.push({
        name,
        ...(designType !== undefined ? { designType } : {}),
        ...(selfWtMultiplier !== undefined ? { selfWtMultiplier } : {}),
        span: row.span,
      });
    }
    return;
  }

  if (upperTable === "JOINT LOADS - FORCE") {
    const joint = getStringField(row, "Joint");
    const loadPat = getStringField(row, "LoadPat") ?? "DEAD";
    if (joint !== undefined) {
      nodalLoads.push({
        joint,
        loadPat,
        f1: getNumberField(row, "F1") ?? 0,
        f2: getNumberField(row, "F2") ?? 0,
        f3: getNumberField(row, "F3") ?? 0,
        m1: getNumberField(row, "M1") ?? 0,
        m2: getNumberField(row, "M2") ?? 0,
        m3: getNumberField(row, "M3") ?? 0,
        span: row.span,
      });
    }
  }
}

/**
 * Parses UC Berkeley SAP IV / SAP2000 `.s2k`, `.sap`, and `.sap4` structural input models.
 */
export function parseSap(text: string, uri = "sample.s2k"): SapProgram {
  const lines = splitLinesWithOffsets(text);
  const control: SapControlInfo = {};
  const tables: SapTableBlock[] = [];
  const joints: SapJoint[] = [];
  const frames: SapFrameElement[] = [];
  const materials: SapMaterial[] = [];
  const loadPatterns: SapLoadPattern[] = [];
  const nodalLoads: SapNodalLoad[] = [];
  const classicCards: SapClassicCard[] = [];
  const comments: SapComment[] = [];
  const parseDiagnostics: SapParseDiagnostic[] = [];

  const jointById = new Map<string, SapJoint>();
  const frameById = new Map<string, SapFrameElement>();
  const materialByName = new Map<string, SapMaterial>();

  let currentTable: SapTableBlock | null = null;
  let hasEndTableData = false;
  let pendingRowBuffer: {
    text: string;
    startOffset: number;
    line: number;
    col: number;
    endOffset: number;
    endLine: number;
    endCol: number;
  } | null = null;

  const flushPendingRow = (): void => {
    if (!pendingRowBuffer || !currentTable) {
      pendingRowBuffer = null;
      return;
    }
    const { fields, diagnostics } = parseKeyValueTokens(
      pendingRowBuffer.text,
      pendingRowBuffer.startOffset,
      pendingRowBuffer.line,
      pendingRowBuffer.col,
    );
    parseDiagnostics.push(...diagnostics);
    if (fields.length > 0) {
      const fieldMap: Record<string, SapField> = {};
      for (const f of fields) {
        fieldMap[f.key] = f;
      }
      const rowSpan = makeSpan(
        pendingRowBuffer.startOffset,
        pendingRowBuffer.endOffset,
        pendingRowBuffer.line,
        pendingRowBuffer.col,
        pendingRowBuffer.endLine,
        pendingRowBuffer.endCol,
      );
      const row: SapTableRow = {
        tableName: currentTable.name,
        fields: fieldMap,
        orderedFields: fields,
        span: rowSpan,
      };
      currentTable.rows.push(row);
      currentTable.span.endOffset = rowSpan.endOffset;
      currentTable.span.endLine = rowSpan.endLine;
      currentTable.span.endCol = rowSpan.endCol;

      populateSemanticsFromRow(
        row,
        control,
        joints,
        jointById,
        frames,
        frameById,
        materials,
        materialByName,
        loadPatterns,
        nodalLoads,
      );
    }
    pendingRowBuffer = null;
  };

  for (const lineInfo of lines) {
    const { raw, line, startOffset } = lineInfo;
    const { code, commentStart } = stripInlineComment(raw);

    if (commentStart !== null) {
      const commentText = raw.slice(commentStart);
      comments.push({
        text: commentText,
        span: makeSpan(startOffset + commentStart, startOffset + raw.length, line, commentStart + 1),
      });
    }

    const trimmed = code.trim();
    if (trimmed.length === 0) {
      continue;
    }

    const leadingWs = code.length - code.trimStart().length;
    const lineSpan = makeSpan(
      startOffset + leadingWs,
      startOffset + code.trimEnd().length,
      line,
      leadingWs + 1,
      line,
      code.trimEnd().length + 1,
    );

    if (/^END\s+TABLE\s+DATA$/i.test(trimmed)) {
      flushPendingRow();
      currentTable = null;
      hasEndTableData = true;
      continue;
    }

    const tableMatch = /^TABLE\s*:\s*(.*)$/i.exec(trimmed);
    if (tableMatch) {
      flushPendingRow();
      const rest = (tableMatch[1] ?? "").trim();
      const quoted = /^"([^"]*)"$/.exec(rest);
      let tableName: string;
      if (quoted) {
        tableName = quoted[1] ?? "";
      } else if (rest.startsWith('"')) {
        tableName = rest.slice(1);
        parseDiagnostics.push({
          code: SapErrorCode.UNTERMINATED_STRING.id,
          rule: SapErrorCode.UNTERMINATED_STRING.rule,
          severity: SapErrorCode.UNTERMINATED_STRING.severity,
          message: SapErrorCode.UNTERMINATED_STRING.message(`TABLE header '${trimmed}'`),
          span: lineSpan,
        });
      } else if (rest.length > 0) {
        tableName = rest;
      } else {
        tableName = "";
        parseDiagnostics.push({
          code: SapErrorCode.SYNTAX_ERROR.id,
          rule: SapErrorCode.SYNTAX_ERROR.rule,
          severity: SapErrorCode.SYNTAX_ERROR.severity,
          message: SapErrorCode.SYNTAX_ERROR.message("TABLE: directive is missing a quoted table name"),
          span: lineSpan,
        });
      }

      const block: SapTableBlock = {
        name: tableName,
        rows: [],
        span: { ...lineSpan },
      };
      tables.push(block);
      currentTable = block;
      continue;
    }

    if (currentTable) {
      const trimmedEnd = code.trimEnd();
      const hasContinuation = /(?:^|\s)_$/.test(trimmedEnd);
      const segmentText = hasContinuation
        ? trimmedEnd
            .slice(0, trimmedEnd.length - 1)
            .trimEnd()
            .slice(leadingWs)
        : trimmed;

      if (pendingRowBuffer) {
        pendingRowBuffer.text += " " + segmentText;
        pendingRowBuffer.endOffset = lineSpan.endOffset;
        pendingRowBuffer.endLine = line;
        pendingRowBuffer.endCol = lineSpan.endCol ?? leadingWs + trimmed.length + 1;
      } else {
        pendingRowBuffer = {
          text: segmentText,
          startOffset: lineSpan.startOffset,
          line,
          col: lineSpan.col,
          endOffset: lineSpan.endOffset,
          endLine: line,
          endCol: lineSpan.endCol ?? leadingWs + trimmed.length + 1,
        };
      }

      if (!hasContinuation) {
        flushPendingRow();
      }
      continue;
    }

    // Outside of TABLE: blocks — check for classic SAP IV cards or key=value pairs
    const tokens = trimmed.split(/\s+/);
    const firstWord = (tokens[0] ?? "").toUpperCase();
    if (CLASSIC_CARD_KEYWORDS.has(firstWord)) {
      const card: SapClassicCard = {
        keyword: firstWord,
        args: tokens.slice(1),
        raw: trimmed,
        span: lineSpan,
      };
      classicCards.push(card);
      if ((firstWord === "HEADING" || firstWord === "TITLE") && tokens.length > 1) {
        control.heading = trimmed.slice((tokens[0] ?? "").length).trim();
      }
      continue;
    }

    if (trimmed.includes("=")) {
      const { fields, diagnostics } = parseKeyValueTokens(trimmed, lineSpan.startOffset, line, lineSpan.col);
      parseDiagnostics.push(...diagnostics);
      if (fields.length > 0) {
        parseDiagnostics.push({
          code: SapErrorCode.SYNTAX_ERROR.id,
          rule: SapErrorCode.SYNTAX_ERROR.rule,
          severity: SapErrorCode.SYNTAX_ERROR.severity,
          message: SapErrorCode.SYNTAX_ERROR.message("Field assignment appears outside a 'TABLE:' block"),
          span: lineSpan,
        });
      }
      continue;
    }

    // Unrecognized freeform text outside any table or classic card
    parseDiagnostics.push({
      code: SapErrorCode.SYNTAX_ERROR.id,
      rule: SapErrorCode.SYNTAX_ERROR.rule,
      severity: SapErrorCode.SYNTAX_ERROR.severity,
      message: SapErrorCode.SYNTAX_ERROR.message(`Unrecognized SAP directive '${tokens[0] ?? trimmed}'`),
      span: lineSpan,
    });
  }

  flushPendingRow();

  const format: SapProgram["format"] =
    tables.length > 0 && classicCards.length > 0
      ? "mixed"
      : classicCards.length > 0 && tables.length === 0
        ? "sap4"
        : "sap2000";

  return {
    uri,
    format,
    hasEndTableData,
    control,
    tables,
    joints,
    frames,
    materials,
    loadPatterns,
    nodalLoads,
    classicCards,
    comments,
    parseDiagnostics,
  };
}
