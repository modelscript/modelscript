// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom line- and token-aware parser for Legacy ASCII VTK DataFiles (1993, Kitware).
 */

import { VtkErrorCode } from "../errors.js";
import type {
  VtkAttributeLocation,
  VtkCellGroup,
  VtkCellGroupKeyword,
  VtkLookupTable,
  VtkParseDiagnostic,
  VtkPoint,
  VtkProgram,
  VtkScalarField,
  VtkSpan,
  VtkStatement,
  VtkVectorField,
} from "../types.js";

const VTK_HEADER_RE = /^#\s*vtk\s+DataFile\s+Version\s+([0-9]+(?:\.[0-9]+)*)\s*$/i;

const VTK_SECTION_KEYWORDS = new Set<string>([
  "DATASET",
  "DIMENSIONS",
  "ORIGIN",
  "SPACING",
  "ASPECT_RATIO",
  "X_COORDINATES",
  "Y_COORDINATES",
  "Z_COORDINATES",
  "POINTS",
  "VERTICES",
  "LINES",
  "POLYGONS",
  "TRIANGLE_STRIPS",
  "CELLS",
  "CELL_TYPES",
  "POINT_DATA",
  "CELL_DATA",
  "SCALARS",
  "VECTORS",
  "NORMALS",
  "TENSORS",
  "TEXTURE_COORDINATES",
  "COLOR_SCALARS",
  "LOOKUP_TABLE",
  "FIELD",
]);

const CELL_GROUP_KEYWORDS = new Set<string>(["VERTICES", "LINES", "POLYGONS", "TRIANGLE_STRIPS", "CELLS"]);

interface LineInfo {
  lineNumber: number; // 1-based
  raw: string;
  trimmed: string;
  startOffset: number;
  endOffset: number;
}

interface Token {
  text: string;
  line: number; // 1-based
  col: number; // 1-based
  startOffset: number;
  endOffset: number;
}

function splitLinesWithOffsets(text: string): LineInfo[] {
  const lines: LineInfo[] = [];
  let offset = 0;
  let lineNumber = 1;
  while (offset <= text.length) {
    const nl = text.indexOf("\n", offset);
    const end = nl === -1 ? text.length : nl;
    let raw = text.slice(offset, end);
    if (raw.endsWith("\r")) {
      raw = raw.slice(0, -1);
    }
    lines.push({
      lineNumber,
      raw,
      trimmed: raw.trim(),
      startOffset: offset,
      endOffset: offset + raw.length,
    });
    if (nl === -1) break;
    offset = nl + 1;
    lineNumber++;
  }
  return lines;
}

function tokenizeLine(line: LineInfo): Token[] {
  const tokens: Token[] = [];
  const raw = line.raw;
  let i = 0;
  while (i < raw.length) {
    while (i < raw.length && (raw[i] === " " || raw[i] === "\t")) {
      i++;
    }
    if (i >= raw.length) break;
    if (raw[i] === "#") {
      // Comment to end of line
      break;
    }
    const start = i;
    while (i < raw.length && raw[i] !== " " && raw[i] !== "\t") {
      i++;
    }
    tokens.push({
      text: raw.slice(start, i),
      line: line.lineNumber,
      col: start + 1,
      startOffset: line.startOffset + start,
      endOffset: line.startOffset + i,
    });
  }
  return tokens;
}

function makeSpan(line: number, col: number, startOffset: number, endOffset: number): VtkSpan {
  return { startOffset, endOffset, line, col };
}

function lineSpan(line: LineInfo): VtkSpan {
  const trimmedStart = line.raw.search(/\S/);
  const col = trimmedStart >= 0 ? trimmedStart + 1 : 1;
  const startOffset = trimmedStart >= 0 ? line.startOffset + trimmedStart : line.startOffset;
  return {
    startOffset,
    endOffset: line.endOffset,
    line: line.lineNumber,
    col,
  };
}

function parseFiniteNumber(token: string): number | null {
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(token)) {
    return null;
  }
  const value = Number(token);
  return Number.isFinite(value) ? value : null;
}

function parseIntStrict(token: string): number | null {
  if (!/^[+-]?\d+$/.test(token)) {
    return null;
  }
  const value = Number.parseInt(token, 10);
  return Number.isSafeInteger(value) ? value : null;
}

function isSectionKeyword(token: string): boolean {
  return VTK_SECTION_KEYWORDS.has(token.toUpperCase());
}

/**
 * Parses a Legacy ASCII VTK DataFile into a structured {@link VtkProgram}.
 */
export function parseVtk(text: string, uri: string = "sample.vtk"): VtkProgram {
  const lines = splitLinesWithOffsets(text);
  const parseDiagnostics: VtkParseDiagnostic[] = [];
  const statements: VtkStatement[] = [];

  let version: string | null = null;
  let title = "";
  let format: string | null = null;
  let headerSpan: VtkSpan | undefined;
  let titleSpan: VtkSpan | undefined;
  let formatSpan: VtkSpan | undefined;

  let bodyStartLineIndex = 0;

  if (lines.length > 0) {
    const first = lines[0]!;
    const headerMatch = VTK_HEADER_RE.exec(first.trimmed);
    if (headerMatch && headerMatch[1]) {
      version = headerMatch[1];
      headerSpan = lineSpan(first);
      statements.push({
        kind: "HEADER",
        keyword: "# vtk DataFile Version",
        summary: `Version ${version}`,
        span: headerSpan,
      });
      bodyStartLineIndex = 1;

      if (lines.length > 1) {
        const second = lines[1]!;
        title = second.trimmed;
        titleSpan = lineSpan(second);
        statements.push({
          kind: "TITLE",
          keyword: "TITLE",
          summary: title || "(untitled)",
          span: titleSpan,
        });
        bodyStartLineIndex = 2;

        if (lines.length > 2) {
          const third = lines[2]!;
          const fmtUpper = third.trimmed.toUpperCase();
          if (fmtUpper === "ASCII" || fmtUpper === "BINARY") {
            format = fmtUpper;
            formatSpan = lineSpan(third);
            statements.push({
              kind: "FORMAT",
              keyword: fmtUpper,
              summary: fmtUpper,
              span: formatSpan,
            });
            bodyStartLineIndex = 3;
          } else if (third.trimmed.length > 0 && !isSectionKeyword(third.trimmed.split(/\s+/)[0] ?? "")) {
            format = third.trimmed;
            formatSpan = lineSpan(third);
            parseDiagnostics.push({
              code: VtkErrorCode.SYNTAX_ERROR.id,
              message: VtkErrorCode.SYNTAX_ERROR.message(
                `expected 'ASCII' or 'BINARY' format, found '${third.trimmed}'`,
              ),
              span: formatSpan,
              severity: "error",
            });
            bodyStartLineIndex = 3;
          }
        }
      }
    } else {
      parseDiagnostics.push({
        code: VtkErrorCode.MISSING_HEADER.id,
        message: VtkErrorCode.MISSING_HEADER.message(),
        span: lineSpan(first),
        severity: "error",
      });
    }
  } else {
    parseDiagnostics.push({
      code: VtkErrorCode.MISSING_HEADER.id,
      message: VtkErrorCode.MISSING_HEADER.message(),
      span: makeSpan(1, 1, 0, 0),
      severity: "error",
    });
  }

  // Tokenize remaining body lines
  const tokens: Token[] = [];
  for (let i = bodyStartLineIndex; i < lines.length; i++) {
    const lineTokens = tokenizeLine(lines[i]!);
    for (const tok of lineTokens) {
      tokens.push(tok);
    }
  }

  let datasetType: string | null = null;
  let datasetSpan: VtkSpan | undefined;
  let dimensions: [number, number, number] | undefined;
  let origin: [number, number, number] | undefined;
  let spacing: [number, number, number] | undefined;
  const xCoordinates: number[] = [];
  const yCoordinates: number[] = [];
  const zCoordinates: number[] = [];
  let declaredPointCount = 0;
  let pointDataType: string | undefined;
  const points: VtkPoint[] = [];
  const cellGroups: VtkCellGroup[] = [];
  const cellTypes: number[] = [];
  let declaredCellTypesCount = 0;
  let pointDataCount: number | undefined;
  let cellDataCount: number | undefined;
  let pointDataSpan: VtkSpan | undefined;
  let cellDataSpan: VtkSpan | undefined;
  let cellTypesSpan: VtkSpan | undefined;
  const scalars: VtkScalarField[] = [];
  const vectors: VtkVectorField[] = [];
  const lookupTables: VtkLookupTable[] = [];

  let currentLocation: VtkAttributeLocation = "POINT_DATA";
  let currentAttributeCount: number | undefined;
  let pendingScalar: VtkScalarField | null = null;

  function consumeNumbers(startIdx: number, maxCount: number | null): { values: number[]; nextIdx: number } {
    const values: number[] = [];
    let idx = startIdx;
    while (idx < tokens.length && (maxCount === null || values.length < maxCount)) {
      const tok = tokens[idx]!;
      if (isSectionKeyword(tok.text)) {
        break;
      }
      const num = parseFiniteNumber(tok.text);
      if (num === null) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message(`expected numeric value, found '${tok.text}'`),
          span: makeSpan(tok.line, tok.col, tok.startOffset, tok.endOffset),
          severity: "error",
        });
        idx++;
        continue;
      }
      values.push(num);
      idx++;
    }
    return { values, nextIdx: idx };
  }

  function consumeIntegers(startIdx: number, maxCount: number | null): { values: number[]; nextIdx: number } {
    const values: number[] = [];
    let idx = startIdx;
    while (idx < tokens.length && (maxCount === null || values.length < maxCount)) {
      const tok = tokens[idx]!;
      if (isSectionKeyword(tok.text)) {
        break;
      }
      const intVal = parseIntStrict(tok.text);
      if (intVal === null) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message(`expected integer value, found '${tok.text}'`),
          span: makeSpan(tok.line, tok.col, tok.startOffset, tok.endOffset),
          severity: "error",
        });
        idx++;
        continue;
      }
      values.push(intVal);
      idx++;
    }
    return { values, nextIdx: idx };
  }

  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    const upper = tok.text.toUpperCase();
    const tokSpan = makeSpan(tok.line, tok.col, tok.startOffset, tok.endOffset);

    // If a scalar field was declared without LOOKUP_TABLE and numeric values follow, consume them
    if (pendingScalar !== null && upper !== "LOOKUP_TABLE") {
      if (!isSectionKeyword(tok.text)) {
        const expected = currentAttributeCount !== undefined ? currentAttributeCount * pendingScalar.numComp : null;
        const consumed = consumeNumbers(idx, expected);
        pendingScalar.values.push(...consumed.values);
        idx = consumed.nextIdx;
        pendingScalar = null;
        continue;
      }
      pendingScalar = null;
    }

    if (upper === "ASCII" || upper === "BINARY") {
      if (format === null) {
        format = upper;
        formatSpan = tokSpan;
        statements.push({ kind: "FORMAT", keyword: upper, summary: upper, span: tokSpan });
      }
      idx++;
      continue;
    }

    if (upper === "DATASET") {
      const typeTok = tokens[idx + 1];
      if (!typeTok) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message("DATASET missing topology type"),
          span: tokSpan,
          severity: "error",
        });
        idx++;
        continue;
      }
      datasetType = typeTok.text.toUpperCase();
      datasetSpan = makeSpan(tok.line, tok.col, tok.startOffset, typeTok.endOffset);
      statements.push({
        kind: "DATASET",
        keyword: "DATASET",
        summary: datasetType,
        span: datasetSpan,
      });
      idx += 2;
      continue;
    }

    if (upper === "DIMENSIONS") {
      const consumed = consumeIntegers(idx + 1, 3);
      if (consumed.values.length < 3) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message("DIMENSIONS requires 3 integer extents (nx ny nz)"),
          span: tokSpan,
          severity: "error",
        });
      } else {
        dimensions = [consumed.values[0]!, consumed.values[1]!, consumed.values[2]!];
        const endTok = tokens[consumed.nextIdx - 1] ?? tok;
        statements.push({
          kind: "DIMENSIONS",
          keyword: "DIMENSIONS",
          summary: `${dimensions[0]} ${dimensions[1]} ${dimensions[2]}`,
          span: makeSpan(tok.line, tok.col, tok.startOffset, endTok.endOffset),
        });
      }
      idx = consumed.nextIdx;
      continue;
    }

    if (upper === "ORIGIN") {
      const consumed = consumeNumbers(idx + 1, 3);
      if (consumed.values.length < 3) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message("ORIGIN requires 3 numeric coordinates"),
          span: tokSpan,
          severity: "error",
        });
      } else {
        origin = [consumed.values[0]!, consumed.values[1]!, consumed.values[2]!];
        const endTok = tokens[consumed.nextIdx - 1] ?? tok;
        statements.push({
          kind: "ORIGIN",
          keyword: "ORIGIN",
          summary: `${origin[0]} ${origin[1]} ${origin[2]}`,
          span: makeSpan(tok.line, tok.col, tok.startOffset, endTok.endOffset),
        });
      }
      idx = consumed.nextIdx;
      continue;
    }

    if (upper === "SPACING" || upper === "ASPECT_RATIO") {
      const consumed = consumeNumbers(idx + 1, 3);
      if (consumed.values.length < 3) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message(`${upper} requires 3 numeric values`),
          span: tokSpan,
          severity: "error",
        });
      } else {
        spacing = [consumed.values[0]!, consumed.values[1]!, consumed.values[2]!];
        const endTok = tokens[consumed.nextIdx - 1] ?? tok;
        statements.push({
          kind: "SPACING",
          keyword: upper,
          summary: `${spacing[0]} ${spacing[1]} ${spacing[2]}`,
          span: makeSpan(tok.line, tok.col, tok.startOffset, endTok.endOffset),
        });
      }
      idx = consumed.nextIdx;
      continue;
    }

    if (upper === "X_COORDINATES" || upper === "Y_COORDINATES" || upper === "Z_COORDINATES") {
      const countTok = tokens[idx + 1];
      const typeTok = tokens[idx + 2];
      const count = countTok ? parseIntStrict(countTok.text) : null;
      if (count === null || !typeTok) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message(`${upper} requires <n> <dataType>`),
          span: tokSpan,
          severity: "error",
        });
        idx++;
        continue;
      }
      const consumed = consumeNumbers(idx + 3, count);
      if (upper === "X_COORDINATES") xCoordinates.push(...consumed.values);
      else if (upper === "Y_COORDINATES") yCoordinates.push(...consumed.values);
      else zCoordinates.push(...consumed.values);

      statements.push({
        kind: "COORDINATES",
        keyword: upper,
        summary: `${count} ${typeTok.text}`,
        span: makeSpan(tok.line, tok.col, tok.startOffset, typeTok.endOffset),
      });
      idx = consumed.nextIdx;
      continue;
    }

    if (upper === "POINTS") {
      const countTok = tokens[idx + 1];
      const typeTok = tokens[idx + 2];
      const count = countTok ? parseIntStrict(countTok.text) : null;
      if (count === null || count < 0 || !typeTok) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message("POINTS requires <n> <dataType>"),
          span: tokSpan,
          severity: "error",
        });
        idx++;
        continue;
      }
      declaredPointCount = count;
      pointDataType = typeTok.text;
      const consumed = consumeNumbers(idx + 3, count * 3);
      for (let p = 0; p + 2 < consumed.values.length; p += 3) {
        points.push({
          x: consumed.values[p]!,
          y: consumed.values[p + 1]!,
          z: consumed.values[p + 2]!,
        });
      }
      statements.push({
        kind: "POINTS",
        keyword: "POINTS",
        summary: `${count} ${typeTok.text}`,
        span: makeSpan(tok.line, tok.col, tok.startOffset, typeTok.endOffset),
      });
      idx = consumed.nextIdx;
      continue;
    }

    if (CELL_GROUP_KEYWORDS.has(upper)) {
      const countTok = tokens[idx + 1];
      const sizeTok = tokens[idx + 2];
      const count = countTok ? parseIntStrict(countTok.text) : null;
      const totalSize = sizeTok ? parseIntStrict(sizeTok.text) : null;
      if (count === null || count < 0 || totalSize === null || totalSize < 0) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message(`${upper} requires <n> <size>`),
          span: tokSpan,
          severity: "error",
        });
        idx++;
        continue;
      }
      const consumed = consumeIntegers(idx + 3, totalSize);
      const cells: number[][] = [];
      let cursor = 0;
      while (cursor < consumed.values.length && cells.length < count) {
        const k = consumed.values[cursor]!;
        cursor++;
        if (k < 0) break;
        const indices: number[] = [];
        for (let c = 0; c < k && cursor < consumed.values.length; c++) {
          indices.push(consumed.values[cursor]!);
          cursor++;
        }
        cells.push(indices);
      }
      const groupSpan = makeSpan(tok.line, tok.col, tok.startOffset, sizeTok!.endOffset);
      cellGroups.push({
        keyword: upper as VtkCellGroupKeyword,
        count,
        totalIntegers: totalSize,
        parsedIntegerCount: consumed.values.length,
        cells,
        span: groupSpan,
      });
      statements.push({
        kind: "CELL_GROUP",
        keyword: upper,
        summary: `${count} ${totalSize}`,
        span: groupSpan,
      });
      idx = consumed.nextIdx;
      continue;
    }

    if (upper === "CELL_TYPES") {
      const countTok = tokens[idx + 1];
      const count = countTok ? parseIntStrict(countTok.text) : null;
      if (count === null || count < 0) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message("CELL_TYPES requires <n>"),
          span: tokSpan,
          severity: "error",
        });
        idx++;
        continue;
      }
      declaredCellTypesCount = count;
      cellTypesSpan = makeSpan(tok.line, tok.col, tok.startOffset, countTok!.endOffset);
      const consumed = consumeIntegers(idx + 2, count);
      cellTypes.push(...consumed.values);
      statements.push({
        kind: "CELL_TYPES",
        keyword: "CELL_TYPES",
        summary: `${count}`,
        span: cellTypesSpan,
      });
      idx = consumed.nextIdx;
      continue;
    }

    if (upper === "POINT_DATA" || upper === "CELL_DATA") {
      const countTok = tokens[idx + 1];
      const count = countTok ? parseIntStrict(countTok.text) : null;
      if (count === null || count < 0) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message(`${upper} requires <n>`),
          span: tokSpan,
          severity: "error",
        });
        idx++;
        continue;
      }
      const secSpan = makeSpan(tok.line, tok.col, tok.startOffset, countTok!.endOffset);
      currentLocation = upper as VtkAttributeLocation;
      currentAttributeCount = count;
      if (upper === "POINT_DATA") {
        pointDataCount = count;
        pointDataSpan = secSpan;
      } else {
        cellDataCount = count;
        cellDataSpan = secSpan;
      }
      statements.push({
        kind: upper === "POINT_DATA" ? "POINT_DATA" : "CELL_DATA",
        keyword: upper,
        summary: `${count}`,
        span: secSpan,
      });
      idx += 2;
      continue;
    }

    if (upper === "SCALARS") {
      const nameTok = tokens[idx + 1];
      const typeTok = tokens[idx + 2];
      if (!nameTok || !typeTok) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message("SCALARS requires <dataName> <dataType> [numComp]"),
          span: tokSpan,
          severity: "error",
        });
        idx++;
        continue;
      }
      let numComp = 1;
      let nextIdx = idx + 3;
      let endTok = typeTok;
      const maybeCompTok = tokens[nextIdx];
      if (maybeCompTok && !isSectionKeyword(maybeCompTok.text)) {
        const parsedComp = parseIntStrict(maybeCompTok.text);
        if (parsedComp !== null && parsedComp > 0 && maybeCompTok.line === tok.line) {
          numComp = parsedComp;
          endTok = maybeCompTok;
          nextIdx++;
        }
      }
      const scalarSpan = makeSpan(tok.line, tok.col, tok.startOffset, endTok.endOffset);
      const scalarField: VtkScalarField = {
        kind: "SCALARS",
        name: nameTok.text,
        dataType: typeTok.text,
        numComp,
        hasExplicitLookupTable: false,
        values: [],
        location: currentLocation,
        span: scalarSpan,
      };
      scalars.push(scalarField);
      pendingScalar = scalarField;
      statements.push({
        kind: "SCALARS",
        keyword: "SCALARS",
        summary: `${nameTok.text} ${typeTok.text} ${numComp}`,
        span: scalarSpan,
      });
      idx = nextIdx;
      continue;
    }

    if (upper === "LOOKUP_TABLE") {
      const nameTok = tokens[idx + 1];
      if (!nameTok) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message("LOOKUP_TABLE requires <tableName> [size]"),
          span: tokSpan,
          severity: "error",
        });
        idx++;
        continue;
      }
      let size: number | undefined;
      let nextIdx = idx + 2;
      let endTok = nameTok;
      const maybeSizeTok = tokens[nextIdx];
      if (maybeSizeTok && maybeSizeTok.line === tok.line && !isSectionKeyword(maybeSizeTok.text)) {
        const parsedSize = parseIntStrict(maybeSizeTok.text);
        if (parsedSize !== null && parsedSize >= 0) {
          size = parsedSize;
          endTok = maybeSizeTok;
          nextIdx++;
        }
      }
      const ltSpan = makeSpan(tok.line, tok.col, tok.startOffset, endTok.endOffset);
      const tableValues: number[][] = [];
      if (size !== undefined) {
        const consumed = consumeNumbers(nextIdx, size * 4);
        for (let r = 0; r + 3 < consumed.values.length; r += 4) {
          tableValues.push([
            consumed.values[r]!,
            consumed.values[r + 1]!,
            consumed.values[r + 2]!,
            consumed.values[r + 3]!,
          ]);
        }
        nextIdx = consumed.nextIdx;
      }
      lookupTables.push({
        name: nameTok.text,
        size,
        values: tableValues,
        span: ltSpan,
      });
      statements.push({
        kind: "LOOKUP_TABLE",
        keyword: "LOOKUP_TABLE",
        summary: size !== undefined ? `${nameTok.text} ${size}` : nameTok.text,
        span: ltSpan,
      });

      if (pendingScalar !== null) {
        pendingScalar.lookupTable = nameTok.text;
        pendingScalar.hasExplicitLookupTable = true;
        const expected = currentAttributeCount !== undefined ? currentAttributeCount * pendingScalar.numComp : null;
        const consumed = consumeNumbers(nextIdx, expected);
        pendingScalar.values.push(...consumed.values);
        nextIdx = consumed.nextIdx;
        pendingScalar = null;
      }
      idx = nextIdx;
      continue;
    }

    if (upper === "VECTORS" || upper === "NORMALS") {
      const nameTok = tokens[idx + 1];
      const typeTok = tokens[idx + 2];
      if (!nameTok || !typeTok) {
        parseDiagnostics.push({
          code: VtkErrorCode.SYNTAX_ERROR.id,
          message: VtkErrorCode.SYNTAX_ERROR.message(`${upper} requires <dataName> <dataType>`),
          span: tokSpan,
          severity: "error",
        });
        idx++;
        continue;
      }
      const vecSpan = makeSpan(tok.line, tok.col, tok.startOffset, typeTok.endOffset);
      const expected = currentAttributeCount !== undefined ? currentAttributeCount * 3 : null;
      const consumed = consumeNumbers(idx + 3, expected);
      const vecValues: [number, number, number][] = [];
      for (let v = 0; v + 2 < consumed.values.length; v += 3) {
        vecValues.push([consumed.values[v]!, consumed.values[v + 1]!, consumed.values[v + 2]!]);
      }
      vectors.push({
        kind: upper as "VECTORS" | "NORMALS",
        name: nameTok.text,
        dataType: typeTok.text,
        values: vecValues,
        location: currentLocation,
        span: vecSpan,
      });
      statements.push({
        kind: upper === "VECTORS" ? "VECTORS" : "NORMALS",
        keyword: upper,
        summary: `${nameTok.text} ${typeTok.text}`,
        span: vecSpan,
      });
      idx = consumed.nextIdx;
      continue;
    }

    // Unknown or unexpected top-level token
    parseDiagnostics.push({
      code: VtkErrorCode.SYNTAX_ERROR.id,
      message: VtkErrorCode.SYNTAX_ERROR.message(`unexpected token '${tok.text}'`),
      span: tokSpan,
      severity: "error",
    });
    idx++;
  }

  // Derive effective pointCount and cellCount
  let pointCount = points.length > 0 ? points.length : declaredPointCount;
  if (pointCount === 0 && dimensions) {
    pointCount = dimensions[0] * dimensions[1] * dimensions[2];
  } else if (pointCount === 0 && (xCoordinates.length > 0 || yCoordinates.length > 0 || zCoordinates.length > 0)) {
    pointCount = Math.max(1, xCoordinates.length) * Math.max(1, yCoordinates.length) * Math.max(1, zCoordinates.length);
  }

  let cellCount = 0;
  for (const grp of cellGroups) {
    cellCount += grp.cells.length > 0 ? grp.cells.length : grp.count;
  }
  if (cellCount === 0 && dimensions) {
    const cx = Math.max(1, dimensions[0] - 1);
    const cy = Math.max(1, dimensions[1] - 1);
    const cz = Math.max(1, dimensions[2] - 1);
    if (dimensions[0] > 0 && dimensions[1] > 0 && dimensions[2] > 0) {
      cellCount =
        dimensions[0] === 1 && dimensions[1] === 1 && dimensions[2] === 1
          ? 0
          : (dimensions[0] > 1 ? cx : 1) * (dimensions[1] > 1 ? cy : 1) * (dimensions[2] > 1 ? cz : 1);
    }
  }

  return {
    uri,
    version,
    title,
    format,
    datasetType,
    dimensions,
    origin,
    spacing,
    xCoordinates,
    yCoordinates,
    zCoordinates,
    declaredPointCount,
    points,
    pointDataType,
    cellGroups,
    cellTypes,
    declaredCellTypesCount,
    pointCount,
    cellCount,
    pointDataCount,
    cellDataCount,
    scalars,
    vectors,
    lookupTables,
    statements,
    parseDiagnostics,
    headerSpan,
    titleSpan,
    formatSpan,
    datasetSpan,
    pointDataSpan,
    cellDataSpan,
    cellTypesSpan,
  };
}
