// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Domain Intermediate Representation (IR) types for NASA PDS3 ODL
 * (Planetary Data System Object Description Language, 1990, NASA JPL).
 */

/**
 * 1-based line/column and 0-based byte offset span in a PDS3 ODL source document.
 */
export interface Pds3Span {
  startOffset: number;
  endOffset: number;
  line: number;
  col: number;
}

/**
 * Numeric scalar value inside a PDS3 ODL label, optionally annotated with `<unit>`.
 */
export interface Pds3NumberValue {
  kind: "number";
  value: number;
  raw: string;
  isInteger: boolean;
  unit?: string | undefined;
  span: Pds3Span;
}

/**
 * Quoted string (`"..."`) or symbol (`'...'`) literal value.
 */
export interface Pds3StringValue {
  kind: "string";
  value: string;
  quoted: boolean;
  quoteChar: '"' | "'";
  unit?: string | undefined;
  span: Pds3Span;
}

/**
 * Unquoted symbolic identifier or enumerator value (e.g., `PDS3`, `FIXED_LENGTH`, `MARS`).
 */
export interface Pds3IdentifierValue {
  kind: "identifier";
  value: string;
  unit?: string | undefined;
  span: Pds3Span;
}

/**
 * ISO-8601 / PDS3 UTC date or timestamp literal (e.g., `1976-07-20T12:00:00Z`).
 */
export interface Pds3DateTimeValue {
  kind: "datetime";
  value: string;
  span: Pds3Span;
}

/**
 * Ordered sequence `(...)` or unordered set `{...}` of ODL values.
 */
export interface Pds3SequenceValue {
  kind: "sequence";
  items: Pds3Value[];
  delimiter: "(" | "{";
  span: Pds3Span;
}

/**
 * Discriminated union of all PDS3 ODL attribute values.
 */
export type Pds3Value = Pds3NumberValue | Pds3StringValue | Pds3IdentifierValue | Pds3DateTimeValue | Pds3SequenceValue;

/**
 * Single `KEY = value [<unit>]` or `^POINTER = value` attribute assignment.
 */
export interface Pds3Attribute {
  kind: "attribute";
  key: string;
  isPointer: boolean;
  value: Pds3Value;
  unit?: string | undefined;
  /** Qualified dot-delimited scope path (e.g. `IMAGE.LINES` or `SLANT_DISTANCE`). */
  path: string;
  span: Pds3Span;
  keySpan: Pds3Span;
}

/**
 * Hierarchical `OBJECT = NAME ... END_OBJECT` or `GROUP = NAME ... END_GROUP` container.
 */
export interface Pds3Block {
  kind: "object" | "group";
  name: string;
  endName?: string | undefined;
  closed: boolean;
  path: string;
  attributes: Pds3Attribute[];
  children: Pds3Block[];
  statements: Pds3Statement[];
  span: Pds3Span;
  nameSpan: Pds3Span;
  endSpan?: Pds3Span | undefined;
}

/**
 * Top-level or nested ODL statement.
 */
export type Pds3Statement = Pds3Attribute | Pds3Block;

/**
 * ODL block comment (`/* ... * /`).
 */
export interface Pds3Comment {
  text: string;
  span: Pds3Span;
}

/**
 * Diagnostic severity levels emitted by the PDS3 parser and linter.
 */
export type Pds3DiagnosticSeverity = "error" | "warning" | "info";

/**
 * Syntax or structural diagnostic captured during PDS3 parsing.
 */
export interface Pds3ParseDiagnostic {
  code: string;
  rule: string;
  severity: Pds3DiagnosticSeverity;
  message: string;
  span: Pds3Span;
}

/**
 * Root parsed representation of a NASA PDS3 ODL label document.
 */
export interface Pds3Program {
  uri: string;
  pdsVersionId?: string | undefined;
  hasEnd: boolean;
  endSpan?: Pds3Span | undefined;
  attributes: Pds3Attribute[];
  blocks: Pds3Block[];
  statements: Pds3Statement[];
  allAttributes: Pds3Attribute[];
  allBlocks: Pds3Block[];
  comments: Pds3Comment[];
  parseDiagnostics: Pds3ParseDiagnostic[];
}

/**
 * Alias for `Pds3Program` representing a parsed PDS3 ODL document.
 */
export type Pds3Document = Pds3Program;
