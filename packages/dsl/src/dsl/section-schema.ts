// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Declarative Section Schema DSL for `.inp`-like, INI-sectioned, and positional
 * engineering decks (EPANET, SWMM, MODFLOW, SPICE, PSS/E).
 *
 * Provides typed column definitions, combinators, line-scoped error recovery,
 * and automatic `TabularConfig` generation without GLR state explosion.
 */

import type { TabularColumnConfig, TabularColumnType, TabularConfig, TabularSheetConfig } from "./tabular-types.js";

export type SectionFieldType = "identifier" | "f64" | "i32" | "string" | "enum" | "timeHours";

export interface SectionFieldDef {
  name: string;
  type: SectionFieldType;
  optional?: boolean | undefined;
  default?: string | number | undefined;
  enumValues?: readonly string[] | undefined;
  /** Target section names this field references (enables auto cross-ref LSP & validation). */
  refSections?: readonly string[] | undefined;
  /** Whether edits to this column invalidate network topology (default: false for numeric params). */
  affectsTopology?: boolean | undefined;
}

export interface SectionSchemaOptions {
  /** Whether adding/removing rows in this section affects graph topology (default: true). */
  affectsTopology?: boolean | undefined;
  /** Optional human-readable description for IDE tabular views. */
  description?: string | undefined;
}

export type SectionSchema =
  | {
      kind: "positional";
      fields: readonly SectionFieldDef[];
      affectsTopology: boolean;
      description?: string | undefined;
    }
  | {
      kind: "variadic";
      prefixFields: readonly SectionFieldDef[];
      restField: SectionFieldDef;
      affectsTopology: boolean;
      description?: string | undefined;
    }
  | {
      kind: "keyword";
      prefixFields: readonly SectionFieldDef[];
      keywords: Readonly<Record<string, SectionFieldDef>>;
      affectsTopology: boolean;
      description?: string | undefined;
    }
  | {
      kind: "opaque";
      affectsTopology: boolean;
      description?: string | undefined;
    };

export function sectionField(
  name: string,
  type: SectionFieldType,
  opts?: Omit<SectionFieldDef, "name" | "type">,
): SectionFieldDef {
  return { name, type, ...opts };
}

export function positionalRow(fields: readonly SectionFieldDef[], opts?: SectionSchemaOptions): SectionSchema {
  return {
    kind: "positional",
    fields,
    affectsTopology: opts?.affectsTopology ?? true,
    description: opts?.description,
  };
}

export function variadicRow(
  prefixFields: readonly SectionFieldDef[],
  restField: SectionFieldDef,
  opts?: SectionSchemaOptions,
): SectionSchema {
  return {
    kind: "variadic",
    prefixFields,
    restField,
    affectsTopology: opts?.affectsTopology ?? false,
    description: opts?.description,
  };
}

export function keywordRow(
  prefixFields: readonly SectionFieldDef[],
  keywords: Readonly<Record<string, SectionFieldDef>>,
  opts?: SectionSchemaOptions,
): SectionSchema {
  return {
    kind: "keyword",
    prefixFields,
    keywords,
    affectsTopology: opts?.affectsTopology ?? true,
    description: opts?.description,
  };
}

export function opaqueSection(opts?: SectionSchemaOptions): SectionSchema {
  return {
    kind: "opaque",
    affectsTopology: opts?.affectsTopology ?? false,
    description: opts?.description,
  };
}

export function defineSections<T extends Record<string, SectionSchema>>(sections: T): T {
  return sections;
}

export interface SectionTokenSpan {
  text: string;
  startOffset: number;
  endOffset: number;
}

export interface SectionDiagnostic {
  code: string;
  severity: "error" | "warning";
  message: string;
  row: number; // 0-based
  startColumn: number; // 1-based
  endColumn: number; // 1-based
  startOffset: number;
  endOffset: number;
  section?: string | undefined;
}

export interface DecodedSectionRow {
  row: number;
  startOffset: number;
  endOffset: number;
  values: Record<string, string | number>;
  restValues?: (string | number)[] | undefined;
  keywordValues?: Record<string, string | number> | undefined;
  fieldRanges: Record<string, { startOffset: number; endOffset: number }>;
  diagnostics: SectionDiagnostic[];
}

export function parseSectionTimeHours(token: string, unitToken?: string): number {
  const trimmed = token.trim();
  if (!trimmed) return Number.NaN;
  let hours = 0;
  if (trimmed.includes(":")) {
    const parts = trimmed.split(":");
    const hh = Number(parts[0] ?? "0");
    const mm = Number(parts[1] ?? "0");
    const ss = Number(parts[2] ?? "0");
    if (Number.isNaN(hh) || Number.isNaN(mm) || Number.isNaN(ss)) return Number.NaN;
    hours = hh + mm / 60.0 + ss / 3600.0;
  } else {
    hours = Number(trimmed);
    if (Number.isNaN(hours)) return Number.NaN;
  }
  const u = unitToken?.toUpperCase();
  if (u === "PM" && hours < 12) hours += 12;
  else if (u === "AM" && hours >= 12) hours -= 12;
  return hours;
}

function decodeScalarField(
  field: SectionFieldDef,
  tok: SectionTokenSpan,
  nextTok: SectionTokenSpan | undefined,
  row: number,
  lineStartOffset: number,
  sectionName: string,
  diagnostics: SectionDiagnostic[],
): { value: string | number; consumedExtra: boolean } {
  const colStart = Math.max(1, tok.startOffset - lineStartOffset + 1);
  const colEnd = Math.max(colStart + 1, tok.endOffset - lineStartOffset + 1);

  if (field.type === "f64" || field.type === "i32") {
    const num = Number(tok.text);
    if (Number.isNaN(num)) {
      diagnostics.push({
        code: "DSL_SECTION_INVALID_NUMBER",
        severity: "error",
        message: `Expected numeric value for '${field.name}' in [${sectionName}], got '${tok.text}'.`,
        row,
        startColumn: colStart,
        endColumn: colEnd,
        startOffset: tok.startOffset,
        endOffset: tok.endOffset,
        section: sectionName,
      });
      return { value: typeof field.default === "number" ? field.default : 0, consumedExtra: false };
    }
    return { value: field.type === "i32" ? Math.trunc(num) : num, consumedExtra: false };
  }

  if (field.type === "timeHours") {
    const u = nextTok?.text.toUpperCase();
    const hasAmPm = u === "AM" || u === "PM";
    const hrs = parseSectionTimeHours(tok.text, hasAmPm ? u : undefined);
    if (Number.isNaN(hrs)) {
      diagnostics.push({
        code: "DSL_SECTION_INVALID_TIME",
        severity: "error",
        message: `Expected time value for '${field.name}' in [${sectionName}], got '${tok.text}'.`,
        row,
        startColumn: colStart,
        endColumn: colEnd,
        startOffset: tok.startOffset,
        endOffset: tok.endOffset,
        section: sectionName,
      });
      return { value: typeof field.default === "number" ? field.default : 0, consumedExtra: false };
    }
    return { value: hrs, consumedExtra: hasAmPm };
  }

  if (field.type === "enum") {
    const upper = tok.text.toUpperCase();
    if (field.enumValues && !field.enumValues.includes(upper)) {
      diagnostics.push({
        code: "DSL_SECTION_INVALID_ENUM",
        severity: "error",
        message: `Invalid value '${tok.text}' for '${field.name}' in [${sectionName}]; expected one of ${field.enumValues.join(", ")}.`,
        row,
        startColumn: colStart,
        endColumn: colEnd,
        startOffset: tok.startOffset,
        endOffset: tok.endOffset,
        section: sectionName,
      });
      return { value: field.default ?? upper, consumedExtra: false };
    }
    return { value: upper, consumedExtra: false };
  }

  return { value: tok.text, consumedExtra: false };
}

/**
 * Decodes a single tokenized line against a `SectionSchema` with full line-scoped error recovery.
 * Malformed cells emit column-scoped diagnostics and fall back to defaults without aborting the row.
 */
export function decodeSectionLine(
  sectionName: string,
  schema: SectionSchema,
  tokens: readonly SectionTokenSpan[],
  row: number,
  lineStartOffset: number,
  lineEndOffset: number,
): DecodedSectionRow {
  const values: Record<string, string | number> = {};
  const fieldRanges: Record<string, { startOffset: number; endOffset: number }> = {};
  const diagnostics: SectionDiagnostic[] = [];

  if (schema.kind === "opaque") {
    return {
      row,
      startOffset: lineStartOffset,
      endOffset: lineEndOffset,
      values: { raw: tokens.map((t) => t.text).join(" ") },
      fieldRanges,
      diagnostics,
    };
  }

  const fixedFields = schema.kind === "positional" ? schema.fields : schema.prefixFields;
  let tokIdx = 0;

  for (const field of fixedFields) {
    const tok = tokens[tokIdx];
    if (!tok) {
      if (!field.optional) {
        const col = Math.max(1, lineEndOffset - lineStartOffset + 1);
        diagnostics.push({
          code: "DSL_SECTION_MISSING_FIELD",
          severity: "error",
          message: `Missing required field '${field.name}' in [${sectionName}].`,
          row,
          startColumn: col,
          endColumn: col + 1,
          startOffset: lineEndOffset,
          endOffset: lineEndOffset,
          section: sectionName,
        });
      }
      if (field.default !== undefined) {
        values[field.name] = field.default;
      } else {
        values[field.name] = field.type === "f64" || field.type === "i32" || field.type === "timeHours" ? 0 : "";
      }
      continue;
    }

    const { value, consumedExtra } = decodeScalarField(
      field,
      tok,
      tokens[tokIdx + 1],
      row,
      lineStartOffset,
      sectionName,
      diagnostics,
    );
    values[field.name] = value;
    fieldRanges[field.name] = { startOffset: tok.startOffset, endOffset: tok.endOffset };
    tokIdx += consumedExtra ? 2 : 1;
  }

  if (schema.kind === "positional") {
    if (tokIdx < tokens.length) {
      const extra = tokens[tokIdx]!;
      const colStart = Math.max(1, extra.startOffset - lineStartOffset + 1);
      const colEnd = Math.max(colStart + 1, tokens[tokens.length - 1]!.endOffset - lineStartOffset + 1);
      diagnostics.push({
        code: "DSL_SECTION_EXTRA_TOKENS",
        severity: "warning",
        message: `Unexpected trailing token '${extra.text}' in [${sectionName}].`,
        row,
        startColumn: colStart,
        endColumn: colEnd,
        startOffset: extra.startOffset,
        endOffset: tokens[tokens.length - 1]!.endOffset,
        section: sectionName,
      });
    }
    return { row, startOffset: lineStartOffset, endOffset: lineEndOffset, values, fieldRanges, diagnostics };
  }

  if (schema.kind === "variadic") {
    const restValues: (string | number)[] = [];
    while (tokIdx < tokens.length) {
      const tok = tokens[tokIdx]!;
      const { value, consumedExtra } = decodeScalarField(
        schema.restField,
        tok,
        tokens[tokIdx + 1],
        row,
        lineStartOffset,
        sectionName,
        diagnostics,
      );
      restValues.push(value);
      tokIdx += consumedExtra ? 2 : 1;
    }
    return {
      row,
      startOffset: lineStartOffset,
      endOffset: lineEndOffset,
      values,
      restValues,
      fieldRanges,
      diagnostics,
    };
  }

  // keywordRow
  const keywordValues: Record<string, string | number> = {};
  while (tokIdx < tokens.length) {
    const keyTok = tokens[tokIdx]!;
    const keyUpper = keyTok.text.toUpperCase();
    const kwField = schema.keywords[keyUpper];
    if (!kwField) {
      const colStart = Math.max(1, keyTok.startOffset - lineStartOffset + 1);
      diagnostics.push({
        code: "DSL_SECTION_UNKNOWN_KEYWORD",
        severity: "warning",
        message: `Unknown keyword '${keyTok.text}' in [${sectionName}].`,
        row,
        startColumn: colStart,
        endColumn: colStart + keyTok.text.length,
        startOffset: keyTok.startOffset,
        endOffset: keyTok.endOffset,
        section: sectionName,
      });
      tokIdx++;
      continue;
    }
    const valTok = tokens[tokIdx + 1];
    if (!valTok) {
      const colStart = Math.max(1, keyTok.startOffset - lineStartOffset + 1);
      diagnostics.push({
        code: "DSL_SECTION_MISSING_FIELD",
        severity: "error",
        message: `Missing value after keyword '${keyUpper}' in [${sectionName}].`,
        row,
        startColumn: colStart,
        endColumn: colStart + keyTok.text.length,
        startOffset: keyTok.startOffset,
        endOffset: keyTok.endOffset,
        section: sectionName,
      });
      tokIdx++;
      continue;
    }
    const { value, consumedExtra } = decodeScalarField(
      kwField,
      valTok,
      tokens[tokIdx + 2],
      row,
      lineStartOffset,
      sectionName,
      diagnostics,
    );
    keywordValues[kwField.name] = value;
    fieldRanges[kwField.name] = { startOffset: valTok.startOffset, endOffset: valTok.endOffset };
    tokIdx += consumedExtra ? 3 : 2;
  }

  return {
    row,
    startOffset: lineStartOffset,
    endOffset: lineEndOffset,
    values,
    keywordValues,
    fieldRanges,
    diagnostics,
  };
}

function fieldTypeToTabular(t: SectionFieldType): TabularColumnType {
  switch (t) {
    case "f64":
    case "i32":
    case "timeHours":
      return "number";
    case "enum":
      return "enum";
    default:
      return "string";
  }
}

/**
 * Generates an IDE `TabularConfig` (with one `TabularSheetConfig` per section)
 * directly from declarative `SectionSchema` definitions.
 */
export function buildSectionTabularConfigs(sections: Record<string, SectionSchema>): TabularConfig {
  const sheets: Record<string, TabularSheetConfig> = {};
  let defaultSheet: string | undefined;

  for (const [secName, schema] of Object.entries(sections)) {
    if (schema.kind === "opaque") continue;
    const fields = schema.kind === "positional" ? schema.fields : schema.prefixFields;
    const columns: TabularColumnConfig[] = fields.map((f) => ({
      id: f.name,
      header: f.name,
      type: f.refSections ? "reference" : fieldTypeToTabular(f.type),
      editable: true,
      required: !f.optional,
      options: f.enumValues ? f.enumValues.map((v) => ({ label: v, value: v })) : undefined,
    }));
    const sheetId = secName.toLowerCase();
    if (!defaultSheet) defaultSheet = sheetId;
    sheets[sheetId] = {
      id: sheetId,
      label: `[${secName}]`,
      title: `[${secName}]`,
      description: schema.description,
      rowRules: ["IniRecord"],
      columns,
    };
  }
  return { sheets, defaultSheet };
}
