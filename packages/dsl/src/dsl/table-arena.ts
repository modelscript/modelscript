// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Columnar `TableArena` for `.inp`-like & INI-sectioned engineering decks.
 *
 * Stores decoded numeric columns in contiguous `Float64Array` / `Int32Array` slabs
 * with line-indexed incremental patching (`patchEdit`), `valueGeneration` /
 * `topologyGeneration` dirty tracking, and O(N) foreign-key cross-reference checks.
 */

import { iterateLinearCstLines, type LinearCstView } from "./linear-cst.js";
import {
  decodeSectionLine,
  type DecodedSectionRow,
  type SectionDiagnostic,
  type SectionFieldDef,
  type SectionSchema,
  type SectionTokenSpan,
} from "./section-schema.js";

export interface SectionSlab {
  name: string;
  schema: SectionSchema;
  headerRow: number; // 0-based line of `[SECTION]`, or -1 if implicit
  endRow: number; // 0-based last line belonging to this section
  rowCount: number;
  rowLines: Int32Array;
  rowStartOffsets: Int32Array;
  rowEndOffsets: Int32Array;
  f64Cols: Map<string, Float64Array>;
  i32Cols: Map<string, Int32Array>;
  strCols: Map<string, string[]>;
  restRows: (string | number)[][];
  keywordBags: Record<string, string | number>[];
  fieldRanges: Record<string, { startOffset: number; endOffset: number }>[];
  lineToRowIdx: Map<number, number>;
}

interface RawLineTokens {
  row: number;
  startOffset: number;
  endOffset: number;
  tokens: SectionTokenSpan[];
  isSectionHeader: boolean;
  sectionHeaderName?: string | undefined;
  unclosedSectionHeader?: boolean | undefined;
}

export interface TableArenaOptions {
  /** Custom regex matching a trimmed line whose capture group 1 is the section name (e.g. `/^BEGIN\s+([A-Z0-9_]+)/i`). */
  sectionHeaderPattern?: RegExp | undefined;
  /** Custom matcher extracting a section name from a trimmed line (takes precedence over `sectionHeaderPattern`). */
  sectionHeaderMatcher?: ((trimmedLine: string) => { name: string; unclosed?: boolean } | null) | undefined;
  /** Inline comment prefix strings (default: `[";", "#"]`). */
  commentPrefixes?: readonly string[] | undefined;
  /** Optional field delimiter (e.g. `","` or `"\t"`) for CSV/TSV tabular mode instead of whitespace. */
  delimiter?: string | undefined;
  /** Default section name when a file has no `[SECTION]` headers (e.g. `"CSV"`). */
  defaultSection?: string | undefined;
  /** Skip the first non-empty line as a CSV column header row (default: `false`). */
  skipHeaderRow?: boolean | undefined;
}

function defaultMatchSectionHeader(trimmed: string): { name: string; unclosed?: boolean } | null {
  if (!trimmed.startsWith("[")) return null;
  const closeIdx = trimmed.indexOf("]");
  if (closeIdx !== -1 && closeIdx === trimmed.length - 1) {
    return { name: trimmed.slice(1, -1).trim().toUpperCase() };
  }
  return { name: trimmed.slice(1).trim().toUpperCase(), unclosed: true };
}

function resolveSectionHeaderMatcher(
  options?: TableArenaOptions,
): (trimmedLine: string) => { name: string; unclosed?: boolean } | null {
  if (options?.sectionHeaderMatcher) return options.sectionHeaderMatcher;
  if (options?.sectionHeaderPattern) {
    const re = options.sectionHeaderPattern;
    return (trimmed: string) => {
      const m = re.exec(trimmed);
      if (!m) return null;
      return { name: (m[1] ?? m[0]).trim().toUpperCase() };
    };
  }
  return defaultMatchSectionHeader;
}

function tokenizeDelimitedLine(
  rawLine: string,
  row: number,
  lineStartOffset: number,
  delimCharCode: number,
): RawLineTokens {
  const lineEndOffset = lineStartOffset + rawLine.length;
  if (rawLine.trim().length === 0) {
    return { row, startOffset: lineStartOffset, endOffset: lineEndOffset, tokens: [], isSectionHeader: false };
  }
  const tokens: SectionTokenSpan[] = [];
  const len = rawLine.length;
  let i = 0;
  while (i <= len) {
    // Skip leading spaces
    while (i < len && rawLine.charCodeAt(i) === 32) i++;
    let tokStart = i;
    let text = "";
    if (i < len && rawLine.charCodeAt(i) === 34) {
      // Quoted CSV field
      i++;
      tokStart = i;
      while (i < len) {
        if (rawLine.charCodeAt(i) === 34) {
          if (i + 1 < len && rawLine.charCodeAt(i + 1) === 34) {
            text += '"';
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          text += rawLine[i]!;
          i++;
        }
      }
      while (i < len && rawLine.charCodeAt(i) !== delimCharCode) i++;
      tokens.push({ text: text.trim(), startOffset: lineStartOffset + tokStart, endOffset: lineStartOffset + i });
    } else {
      while (i < len && rawLine.charCodeAt(i) !== delimCharCode) i++;
      text = rawLine.slice(tokStart, i).trim();
      tokens.push({ text, startOffset: lineStartOffset + tokStart, endOffset: lineStartOffset + i });
    }
    if (i >= len) break;
    i++; // consume delimiter
  }
  return { row, startOffset: lineStartOffset, endOffset: lineEndOffset, tokens, isSectionHeader: false };
}

function tokenizeRawLine(
  rawLine: string,
  row: number,
  lineStartOffset: number,
  matchHeader: (trimmed: string) => { name: string; unclosed?: boolean } | null,
  commentPrefixes: readonly string[],
  delimiter?: string,
): RawLineTokens {
  if (delimiter && delimiter.length === 1) {
    return tokenizeDelimitedLine(rawLine, row, lineStartOffset, delimiter.charCodeAt(0));
  }
  const lineEndOffset = lineStartOffset + rawLine.length;
  let cutIdx = rawLine.length;
  for (const prefix of commentPrefixes) {
    const idx = rawLine.indexOf(prefix);
    if (idx !== -1 && idx < cutIdx) cutIdx = idx;
  }

  const codeSlice = rawLine.slice(0, cutIdx);
  const trimmed = codeSlice.trim();
  if (trimmed.length === 0) {
    return { row, startOffset: lineStartOffset, endOffset: lineEndOffset, tokens: [], isSectionHeader: false };
  }

  const hdr = matchHeader(trimmed);
  if (hdr) {
    return {
      row,
      startOffset: lineStartOffset,
      endOffset: lineEndOffset,
      tokens: [],
      isSectionHeader: true,
      sectionHeaderName: hdr.name,
      unclosedSectionHeader: hdr.unclosed,
    };
  }

  const tokens: SectionTokenSpan[] = [];
  let i = 0;
  const len = codeSlice.length;
  while (i < len) {
    while (i < len && codeSlice.charCodeAt(i) <= 32) i++;
    if (i >= len) break;
    const tokStart = i;
    while (i < len && codeSlice.charCodeAt(i) > 32) i++;
    tokens.push({
      text: codeSlice.slice(tokStart, i),
      startOffset: lineStartOffset + tokStart,
      endOffset: lineStartOffset + i,
    });
  }
  return { row, startOffset: lineStartOffset, endOffset: lineEndOffset, tokens, isSectionHeader: false };
}

function computeLineStarts(source: string): Int32Array {
  const starts: number[] = [0];
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return Int32Array.from(starts);
}

function getSchemaFixedFields(schema: SectionSchema): readonly SectionFieldDef[] {
  if (schema.kind === "opaque") return [];
  return schema.kind === "positional" ? schema.fields : schema.prefixFields;
}

function allocateSlabFromRows(
  name: string,
  schema: SectionSchema,
  headerRow: number,
  endRow: number,
  rows: DecodedSectionRow[],
): SectionSlab {
  const rowCount = rows.length;
  const rowLines = new Int32Array(rowCount);
  const rowStartOffsets = new Int32Array(rowCount);
  const rowEndOffsets = new Int32Array(rowCount);
  const f64Cols = new Map<string, Float64Array>();
  const i32Cols = new Map<string, Int32Array>();
  const strCols = new Map<string, string[]>();
  const restRows: (string | number)[][] = [];
  const keywordBags: Record<string, string | number>[] = [];
  const fieldRanges: Record<string, { startOffset: number; endOffset: number }>[] = [];
  const lineToRowIdx = new Map<number, number>();

  const fields = getSchemaFixedFields(schema);
  for (const f of fields) {
    if (f.type === "f64" || f.type === "timeHours") {
      f64Cols.set(f.name, new Float64Array(rowCount));
    } else if (f.type === "i32") {
      i32Cols.set(f.name, new Int32Array(rowCount));
    } else {
      strCols.set(f.name, new Array<string>(rowCount));
    }
  }

  for (let i = 0; i < rowCount; i++) {
    const r = rows[i]!;
    rowLines[i] = r.row;
    rowStartOffsets[i] = r.startOffset;
    rowEndOffsets[i] = r.endOffset;
    lineToRowIdx.set(r.row, i);
    fieldRanges.push(r.fieldRanges);
    if (r.restValues) restRows.push(r.restValues);
    if (r.keywordValues) keywordBags.push(r.keywordValues);

    for (const f of fields) {
      const val = r.values[f.name];
      if (f.type === "f64" || f.type === "timeHours") {
        f64Cols.get(f.name)![i] = typeof val === "number" ? val : 0;
      } else if (f.type === "i32") {
        i32Cols.get(f.name)![i] = typeof val === "number" ? Math.trunc(val) : 0;
      } else {
        strCols.get(f.name)![i] = val !== undefined ? String(val) : "";
      }
    }
  }

  return {
    name,
    schema,
    headerRow,
    endRow,
    rowCount,
    rowLines,
    rowStartOffsets,
    rowEndOffsets,
    f64Cols,
    i32Cols,
    strCols,
    restRows,
    keywordBags,
    fieldRanges,
    lineToRowIdx,
  };
}

export class TableArena {
  public source: string;
  public lineStarts: Int32Array;
  public readonly schemas: Readonly<Record<string, SectionSchema>>;
  public readonly slabs = new Map<string, SectionSlab>();
  public readonly lineDiagnostics = new Map<number, SectionDiagnostic[]>();
  public valueGeneration = 1;
  public topologyGeneration = 1;
  private readonly matchHeader: (trimmed: string) => { name: string; unclosed?: boolean } | null;
  private readonly commentPrefixes: readonly string[];
  private readonly delimiter?: string | undefined;
  private readonly defaultSection?: string | undefined;
  private readonly skipHeaderRow: boolean;

  private constructor(source: string, schemas: Readonly<Record<string, SectionSchema>>, options?: TableArenaOptions) {
    this.source = source;
    this.lineStarts = computeLineStarts(source);
    this.schemas = schemas;
    this.matchHeader = resolveSectionHeaderMatcher(options);
    this.commentPrefixes = options?.commentPrefixes ?? [";", "#"];
    this.delimiter = options?.delimiter;
    this.defaultSection = options?.defaultSection;
    this.skipHeaderRow = options?.skipHeaderRow ?? false;
  }

  /**
   * Builds a `TableArena` from source text and optional `LinearCstView` (WASM GLR CST).
   */
  public static fromSource(
    source: string,
    schemas: Readonly<Record<string, SectionSchema>>,
    linearView?: LinearCstView | null,
    options?: TableArenaOptions,
  ): TableArena {
    const arena = new TableArena(source, schemas, options);
    arena.rebuildAll(linearView);
    return arena;
  }

  /**
   * Parses a CSV/TSV text file directly into a single columnar `TableArena` slab
   * (`arena.slabs.get("CSV")` or custom `defaultSection`), with zero intermediate row objects.
   */
  public static fromCsv(
    csvSource: string,
    rowSchema: SectionSchema,
    options?: Omit<TableArenaOptions, "sectionHeaderPattern" | "sectionHeaderMatcher">,
  ): TableArena {
    const secName = (options?.defaultSection ?? "CSV").toUpperCase();
    return TableArena.fromSource(csvSource, { [secName]: rowSchema }, null, {
      delimiter: options?.delimiter ?? ",",
      defaultSection: secName,
      skipHeaderRow: options?.skipHeaderRow ?? true,
      commentPrefixes: options?.commentPrefixes ?? [],
    });
  }

  private rebuildAll(linearView?: LinearCstView | null): void {
    this.slabs.clear();
    this.lineDiagnostics.clear();
    this.lineStarts = computeLineStarts(this.source);

    const parsedLines: RawLineTokens[] = [];
    if (linearView) {
      // Stream tokens from WASM linear CST without SyntaxNode allocations
      const skip = new Set<string>(["IniComment"]);
      const rowTokenMap = new Map<number, SectionTokenSpan[]>();
      iterateLinearCstLines(
        linearView,
        (row, tokens) => {
          rowTokenMap.set(
            row,
            tokens.map((t) => ({ text: t.text, startOffset: t.startOffset, endOffset: t.endOffset })),
          );
        },
        { skipTypes: skip },
      );

      for (let r = 0; r < this.lineStarts.length; r++) {
        const startOff = this.lineStarts[r]!;
        const nextOff = r + 1 < this.lineStarts.length ? this.lineStarts[r + 1]! - 1 : this.source.length;
        const rawLine = this.source.slice(startOff, Math.max(startOff, nextOff)).replace(/\r$/, "");
        const trimmed = rawLine.trim();
        if (this.matchHeader(trimmed)) {
          parsedLines.push(
            tokenizeRawLine(rawLine, r, startOff, this.matchHeader, this.commentPrefixes, this.delimiter),
          );
        } else {
          const cstToks = rowTokenMap.get(r);
          if (cstToks && cstToks.length > 0 && !this.delimiter) {
            parsedLines.push({
              row: r,
              startOffset: startOff,
              endOffset: startOff + rawLine.length,
              tokens: cstToks,
              isSectionHeader: false,
            });
          } else {
            parsedLines.push(
              tokenizeRawLine(rawLine, r, startOff, this.matchHeader, this.commentPrefixes, this.delimiter),
            );
          }
        }
      }
    } else {
      for (let r = 0; r < this.lineStarts.length; r++) {
        const startOff = this.lineStarts[r]!;
        const nextOff = r + 1 < this.lineStarts.length ? this.lineStarts[r + 1]! - 1 : this.source.length;
        const rawLine = this.source.slice(startOff, Math.max(startOff, nextOff)).replace(/\r$/, "");
        parsedLines.push(tokenizeRawLine(rawLine, r, startOff, this.matchHeader, this.commentPrefixes, this.delimiter));
      }
    }

    let currentSec = this.defaultSection ?? "";
    let currentHeaderRow = -1;
    let skippedCsvHeader = false;
    let currentRows: DecodedSectionRow[] = [];

    const flushSection = (endRow: number) => {
      if (!currentSec) return;
      const schema = this.schemas[currentSec];
      if (!schema) return;
      const existing = this.slabs.get(currentSec);
      if (existing) {
        // Merge if section appears multiple times in file
        const merged = this.mergeRows(existing, currentRows, endRow);
        this.slabs.set(currentSec, merged);
      } else {
        this.slabs.set(currentSec, allocateSlabFromRows(currentSec, schema, currentHeaderRow, endRow, currentRows));
      }
      currentRows = [];
    };

    for (let r = 0; r < parsedLines.length; r++) {
      const line = parsedLines[r]!;
      if (line.isSectionHeader) {
        flushSection(r - 1);
        currentSec = line.sectionHeaderName ?? "";
        currentHeaderRow = r;
        if (line.unclosedSectionHeader) {
          this.lineDiagnostics.set(r, [
            {
              code: "DSL_SECTION_UNCLOSED_HEADER",
              severity: "error",
              message: `Unclosed section header '[${currentSec}' — expected closing ']'.`,
              row: r,
              startColumn: 1,
              endColumn: Math.max(2, line.endOffset - line.startOffset + 1),
              startOffset: line.startOffset,
              endOffset: line.endOffset,
              section: currentSec,
            },
          ]);
        }
        continue;
      }

      if (!currentSec || line.tokens.length === 0) continue;
      if (this.skipHeaderRow && !skippedCsvHeader) {
        skippedCsvHeader = true;
        continue;
      }
      const schema = this.schemas[currentSec];
      if (!schema) continue;

      const decoded = decodeSectionLine(currentSec, schema, line.tokens, r, line.startOffset, line.endOffset);
      if (decoded.diagnostics.length > 0) {
        this.lineDiagnostics.set(r, decoded.diagnostics);
      }
      currentRows.push(decoded);
    }

    flushSection(parsedLines.length - 1);
  }

  private mergeRows(existing: SectionSlab, extraRows: DecodedSectionRow[], endRow: number): SectionSlab {
    const allRows: DecodedSectionRow[] = [];
    const fields = getSchemaFixedFields(existing.schema);
    for (let i = 0; i < existing.rowCount; i++) {
      const values: Record<string, string | number> = {};
      for (const f of fields) {
        if (f.type === "f64" || f.type === "timeHours") values[f.name] = existing.f64Cols.get(f.name)![i]!;
        else if (f.type === "i32") values[f.name] = existing.i32Cols.get(f.name)![i]!;
        else values[f.name] = existing.strCols.get(f.name)![i]!;
      }
      allRows.push({
        row: existing.rowLines[i]!,
        startOffset: existing.rowStartOffsets[i]!,
        endOffset: existing.rowEndOffsets[i]!,
        values,
        restValues: existing.restRows[i],
        keywordValues: existing.keywordBags[i],
        fieldRanges: existing.fieldRanges[i] ?? {},
        diagnostics: [],
      });
    }
    allRows.push(...extraRows);
    return allocateSlabFromRows(existing.name, existing.schema, existing.headerRow, endRow, allRows);
  }

  /**
   * Incrementally patches `TableArena` for an edit spanning `[startRow, oldEndRow] -> [startRow, newEndRow]`.
   *
   * - Value-only fast path (`oldEndRow === newEndRow`, no `[SECTION]` header touched):
   *   Re-decodes only `[startRow .. newEndRow]` and patches slab columns in place in O(changed lines).
   * - Section-local structural path: Re-decodes only the affected section when lines are inserted/deleted inside it.
   * - Full rebuild fallback when section headers are added/removed/crossed.
   */
  public patchEdit(
    newSource: string,
    startRow: number,
    oldEndRow: number,
    newEndRow: number,
  ): { mode: "value-patch" | "section-rebuild" | "full-rebuild" } {
    this.source = newSource;
    const newLineStarts = computeLineStarts(newSource);
    const lineDelta = newEndRow - oldEndRow;

    // Locate which slab owns [startRow, oldEndRow]
    let targetSlab: SectionSlab | undefined;
    for (const slab of this.slabs.values()) {
      if (startRow > slab.headerRow && oldEndRow <= slab.endRow) {
        targetSlab = slab;
        break;
      }
    }

    // Check if any edited line became or was a section header
    let touchesHeader = false;
    for (let r = startRow; r <= newEndRow && r < newLineStarts.length; r++) {
      const sOff = newLineStarts[r]!;
      const eOff = r + 1 < newLineStarts.length ? newLineStarts[r + 1]! - 1 : newSource.length;
      const trimmed = newSource.slice(sOff, Math.max(sOff, eOff)).trim();
      if (this.matchHeader(trimmed)) {
        touchesHeader = true;
        break;
      }
    }

    // 1. O(changed lines) value-only fast path
    if (lineDelta === 0 && !touchesHeader && targetSlab) {
      this.lineStarts = newLineStarts;
      let allMapped = true;
      for (let r = startRow; r <= newEndRow; r++) {
        if (!targetSlab.lineToRowIdx.has(r)) {
          allMapped = false;
          break;
        }
      }

      if (allMapped) {
        const fields = getSchemaFixedFields(targetSlab.schema);
        let topologyTouched = false;

        for (let r = startRow; r <= newEndRow; r++) {
          const rowIdx = targetSlab.lineToRowIdx.get(r)!;
          const sOff = newLineStarts[r]!;
          const eOff = r + 1 < newLineStarts.length ? newLineStarts[r + 1]! - 1 : newSource.length;
          const rawLine = newSource.slice(sOff, Math.max(sOff, eOff)).replace(/\r$/, "");
          const tokLine = tokenizeRawLine(rawLine, r, sOff, this.matchHeader, this.commentPrefixes, this.delimiter);

          if (tokLine.tokens.length === 0) {
            allMapped = false;
            break;
          }

          const decoded = decodeSectionLine(
            targetSlab.name,
            targetSlab.schema,
            tokLine.tokens,
            r,
            sOff,
            tokLine.endOffset,
          );
          if (decoded.diagnostics.length > 0) {
            this.lineDiagnostics.set(r, decoded.diagnostics);
          } else {
            this.lineDiagnostics.delete(r);
          }

          targetSlab.rowStartOffsets[rowIdx] = decoded.startOffset;
          targetSlab.rowEndOffsets[rowIdx] = decoded.endOffset;
          targetSlab.fieldRanges[rowIdx] = decoded.fieldRanges;
          if (decoded.restValues) targetSlab.restRows[rowIdx] = decoded.restValues;
          if (decoded.keywordValues) targetSlab.keywordBags[rowIdx] = decoded.keywordValues;

          for (const f of fields) {
            const val = decoded.values[f.name];
            if (f.type === "f64" || f.type === "timeHours") {
              const col = targetSlab.f64Cols.get(f.name)!;
              const numVal = typeof val === "number" ? val : 0;
              if (col[rowIdx] !== numVal && f.affectsTopology) topologyTouched = true;
              col[rowIdx] = numVal;
            } else if (f.type === "i32") {
              const col = targetSlab.i32Cols.get(f.name)!;
              const intVal = typeof val === "number" ? Math.trunc(val) : 0;
              if (col[rowIdx] !== intVal && f.affectsTopology) topologyTouched = true;
              col[rowIdx] = intVal;
            } else {
              const col = targetSlab.strCols.get(f.name)!;
              const strVal = val !== undefined ? String(val) : "";
              if (col[rowIdx] !== strVal && (f.affectsTopology || f.refSections)) topologyTouched = true;
              col[rowIdx] = strVal;
            }
          }
        }

        if (allMapped) {
          this.valueGeneration++;
          if (topologyTouched) this.topologyGeneration++;
          return { mode: "value-patch" };
        }
      }
    }

    // 2. Section-local structural rebuild (insert/delete rows inside one section)
    if (!touchesHeader && targetSlab) {
      this.lineStarts = newLineStarts;
      const newSecEnd = targetSlab.endRow + lineDelta;
      const newRows: DecodedSectionRow[] = [];

      // Clear old diagnostics in this section range and shift diagnostics below
      for (const [diagRow, diags] of Array.from(this.lineDiagnostics.entries())) {
        if (diagRow >= targetSlab.headerRow && diagRow <= targetSlab.endRow) {
          this.lineDiagnostics.delete(diagRow);
        } else if (diagRow > targetSlab.endRow && lineDelta !== 0) {
          this.lineDiagnostics.delete(diagRow);
          for (const d of diags) d.row += lineDelta;
          this.lineDiagnostics.set(diagRow + lineDelta, diags);
        }
      }

      for (let r = targetSlab.headerRow + 1; r <= newSecEnd && r < newLineStarts.length; r++) {
        const sOff = newLineStarts[r]!;
        const eOff = r + 1 < newLineStarts.length ? newLineStarts[r + 1]! - 1 : newSource.length;
        const rawLine = newSource.slice(sOff, Math.max(sOff, eOff)).replace(/\r$/, "");
        const tokLine = tokenizeRawLine(rawLine, r, sOff, this.matchHeader, this.commentPrefixes);
        if (tokLine.tokens.length === 0) continue;
        const decoded = decodeSectionLine(
          targetSlab.name,
          targetSlab.schema,
          tokLine.tokens,
          r,
          sOff,
          tokLine.endOffset,
        );
        if (decoded.diagnostics.length > 0) {
          this.lineDiagnostics.set(r, decoded.diagnostics);
        }
        newRows.push(decoded);
      }

      const oldEnd = targetSlab.endRow;
      this.slabs.set(
        targetSlab.name,
        allocateSlabFromRows(targetSlab.name, targetSlab.schema, targetSlab.headerRow, newSecEnd, newRows),
      );

      // Shift subsequent slabs' line indices
      if (lineDelta !== 0) {
        for (const slab of this.slabs.values()) {
          if (slab.headerRow > oldEnd) {
            slab.headerRow += lineDelta;
            slab.endRow += lineDelta;
            slab.lineToRowIdx.clear();
            for (let i = 0; i < slab.rowCount; i++) {
              const shifted = slab.rowLines[i]! + lineDelta;
              slab.rowLines[i] = shifted;
              slab.lineToRowIdx.set(shifted, i);
            }
          }
        }
      }

      this.valueGeneration++;
      if (targetSlab.schema.affectsTopology) this.topologyGeneration++;
      return { mode: "section-rebuild" };
    }

    // 3. Full rebuild fallback
    this.rebuildAll(null);
    this.valueGeneration++;
    this.topologyGeneration++;
    return { mode: "full-rebuild" };
  }

  public getAllDiagnostics(): SectionDiagnostic[] {
    const out: SectionDiagnostic[] = [];
    for (const list of this.lineDiagnostics.values()) {
      out.push(...list);
    }
    return out;
  }

  /**
   * Creates a copy-on-write Scenario/Alternative fork of this `TableArena`,
   * sharing unmodified `SectionSlab` buffers while applying numeric/string cell overrides.
   */
  public fork(overrides?: {
    f64?: Array<{ section: string; column: string; rowIndex: number; value: number }> | undefined;
    str?: Array<{ section: string; column: string; rowIndex: number; value: string }> | undefined;
  }): TableArena {
    const child = new TableArena(this.source, this.schemas, {
      sectionHeaderMatcher: this.matchHeader,
      commentPrefixes: this.commentPrefixes,
    });
    child.lineStarts = this.lineStarts;
    child.valueGeneration = this.valueGeneration;
    child.topologyGeneration = this.topologyGeneration;

    // Share all slabs by default (copy-on-write on overridden sections)
    for (const [k, slab] of this.slabs.entries()) {
      child.slabs.set(k, slab);
    }

    const clonedSections = new Set<string>();
    const ensureClonedSlab = (secKey: string): SectionSlab | undefined => {
      const upper = secKey.toUpperCase();
      const orig = child.slabs.get(upper);
      if (!orig) return undefined;
      if (clonedSections.has(upper)) return orig;

      const f64Cols = new Map<string, Float64Array>();
      for (const [c, arr] of orig.f64Cols.entries()) f64Cols.set(c, new Float64Array(arr));
      const i32Cols = new Map<string, Int32Array>();
      for (const [c, arr] of orig.i32Cols.entries()) i32Cols.set(c, new Int32Array(arr));
      const strCols = new Map<string, string[]>();
      for (const [c, arr] of orig.strCols.entries()) strCols.set(c, [...arr]);

      const cloned: SectionSlab = {
        ...orig,
        f64Cols,
        i32Cols,
        strCols,
      };
      child.slabs.set(upper, cloned);
      clonedSections.add(upper);
      return cloned;
    };

    let topologyTouched = false;
    for (const ov of overrides?.f64 ?? []) {
      const slab = ensureClonedSlab(ov.section);
      const col = slab?.f64Cols.get(ov.column);
      if (col && ov.rowIndex >= 0 && ov.rowIndex < col.length) {
        col[ov.rowIndex] = ov.value;
        child.valueGeneration++;
      }
    }
    for (const ov of overrides?.str ?? []) {
      const slab = ensureClonedSlab(ov.section);
      const col = slab?.strCols.get(ov.column);
      if (col && ov.rowIndex >= 0 && ov.rowIndex < col.length) {
        col[ov.rowIndex] = ov.value;
        child.valueGeneration++;
        topologyTouched = true;
      }
    }
    if (topologyTouched) child.topologyGeneration++;
    return child;
  }
}

/**
 * Validates all `refSections` foreign-key references across a `TableArena` in O(N) time.
 */
export function validateSectionReferences(arena: TableArena): SectionDiagnostic[] {
  const diagnostics: SectionDiagnostic[] = [];

  // Build ID sets per section (first string/identifier column, typically `id`)
  const sectionIds = new Map<string, Set<string>>();
  for (const [secName, slab] of arena.slabs.entries()) {
    const fields = getSchemaFixedFields(slab.schema);
    const idField = fields.find((f) => f.name === "id") ?? fields[0];
    if (idField && slab.strCols.has(idField.name)) {
      const ids = new Set<string>();
      for (const val of slab.strCols.get(idField.name)!) {
        if (val) ids.add(val.toLowerCase());
      }
      sectionIds.set(secName.toUpperCase(), ids);
    }
  }

  for (const [secName, slab] of arena.slabs.entries()) {
    const fields = getSchemaFixedFields(slab.schema);
    for (const f of fields) {
      if (!f.refSections || f.refSections.length === 0) continue;
      const col = slab.strCols.get(f.name);
      if (!col) continue;

      for (let i = 0; i < slab.rowCount; i++) {
        const refVal = col[i]!;
        if (!refVal) continue;
        const refLower = refVal.toLowerCase();
        let found = false;
        for (const targetSec of f.refSections) {
          if (sectionIds.get(targetSec.toUpperCase())?.has(refLower)) {
            found = true;
            break;
          }
        }
        if (!found) {
          const r = slab.rowLines[i]!;
          const lineStart = arena.lineStarts[r] ?? 0;
          const span = slab.fieldRanges[i]?.[f.name];
          const startOff = span?.startOffset ?? slab.rowStartOffsets[i] ?? 0;
          const endOff = span?.endOffset ?? slab.rowEndOffsets[i] ?? startOff;
          diagnostics.push({
            code: "DSL_SECTION_UNRESOLVED_REF",
            severity: "error",
            message: `Unresolved reference '${refVal}' for '${f.name}' in [${secName}] (expected in ${f.refSections.join(" | ")}).`,
            row: r,
            startColumn: Math.max(1, startOff - lineStart + 1),
            endColumn: Math.max(2, endOff - lineStart + 1),
            startOffset: startOff,
            endOffset: endOff,
            section: secName,
          });
        }
      }
    }
  }

  return diagnostics;
}
