// SPDX-License-Identifier: AGPL-3.0-or-later

import { GedcomErrorCode } from "./errors.js";

export interface GedcomSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: GedcomSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => GedcomSyntaxNode | null) | undefined;
}

export interface GedcomLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly line?: number | undefined;
}

export interface ParsedGedcomLine {
  readonly lineNumber: number;
  readonly level: number;
  readonly xref?: string | undefined;
  readonly tag: string;
  readonly value: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface ParsedGedcomDate {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly scalar: number;
  readonly raw: string;
}

const GEDCOM_MONTHS: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const XREF_EXACT_RE = /^@[A-Za-z0-9_.:-]+@$/;
const GEDCOM_LINE_RE = /^\s*([0-9]+)\s+(?:(@[A-Za-z0-9_.:-]+@)\s+)?([A-Za-z_][A-Za-z0-9_]*)(?:\s+(.*))?$/;

/**
 * Parses common GEDCOM 5.5.1/7.0 date values (`14 MAY 1950`, `ABT 1920`, `1950-05-14`, `BET 1900 AND 1905`).
 */
export function parseGedcomDate(raw: string): ParsedGedcomDate | null {
  let cleaned = raw.trim().toUpperCase();
  if (!cleaned) return null;

  // Handle BET d1 AND d2 -> take first bound
  const betMatch = /^BET\s+(.+?)\s+AND\s+(.+)$/.exec(cleaned);
  if (betMatch) {
    cleaned = (betMatch[1] ?? "").trim();
  }
  // Strip qualifiers like ABT, EST, CAL, BEF, AFT, INT, FROM, TO
  cleaned = cleaned.replace(/^(?:ABT|EST|CAL|BEF|AFT|INT|FROM|TO)\s+/, "").trim();

  // ISO format YYYY-MM-DD or YYYY-MM
  const isoMatch = /^(\d{4})-(\d{1,2})(?:-(\d{1,2}))?$/.exec(cleaned);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = isoMatch[3] ? Number(isoMatch[3]) : 1;
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) {
      return { year, month, day, scalar: year * 10000 + month * 100 + day, raw };
    }
  }

  // DD MMM YYYY
  const dmyMatch = /^(\d{1,2})\s+([A-Z]{3})\s+(\d{3,4})(?:\/\d+)?$/.exec(cleaned);
  if (dmyMatch) {
    const day = Number(dmyMatch[1]);
    const month = GEDCOM_MONTHS[dmyMatch[2] ?? ""];
    const year = Number(dmyMatch[3]);
    if (month !== undefined && day >= 1 && day <= 31) {
      return { year, month, day, scalar: year * 10000 + month * 100 + day, raw };
    }
  }

  // MMM YYYY
  const myMatch = /^([A-Z]{3})\s+(\d{3,4})$/.exec(cleaned);
  if (myMatch) {
    const month = GEDCOM_MONTHS[myMatch[1] ?? ""];
    const year = Number(myMatch[2]);
    if (month !== undefined) {
      return { year, month, day: 1, scalar: year * 10000 + month * 100 + 1, raw };
    }
  }

  // YYYY
  const yMatch = /^(\d{3,4})$/.exec(cleaned);
  if (yMatch) {
    const year = Number(yMatch[1]);
    return { year, month: 1, day: 1, scalar: year * 10000 + 101, raw };
  }

  return null;
}

/**
 * Splits GEDCOM source text into parsed line records with character offsets.
 */
export function parseGedcomLines(source: string): ParsedGedcomLine[] {
  const result: ParsedGedcomLine[] = [];
  const parts = source.split("\n");
  let offset = 0;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    const raw = part.endsWith("\r") ? part.slice(0, -1) : part;
    const startOffset = offset;
    const endOffset = offset + raw.length;
    offset += part.length + 1;

    if (raw.trim().length === 0) continue;
    const m = GEDCOM_LINE_RE.exec(raw);
    if (!m) continue;
    result.push({
      lineNumber: i + 1,
      level: Number(m[1]),
      xref: m[2],
      tag: (m[3] ?? "").toUpperCase(),
      value: (m[4] ?? "").trim(),
      startOffset,
      endOffset,
    });
  }
  return result;
}

function getChildren(node: GedcomSyntaxNode): GedcomSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: GedcomSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

function spanOf(node: GedcomSyntaxNode): { startOffset: number; endOffset: number } {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

function textOf(node: GedcomSyntaxNode, sourceText?: string): string {
  const { startOffset, endOffset } = spanOf(node);
  if (sourceText !== undefined && endOffset >= startOffset) {
    return sourceText.slice(startOffset, endOffset);
  }
  if (node.text !== undefined) return node.text;
  return getChildren(node)
    .map((c) => textOf(c, sourceText))
    .join("");
}

function collectParseErrors(
  rootNode: GedcomSyntaxNode,
  sourceText: string | undefined,
  diagnostics: GedcomLintDiagnostic[],
): void {
  const walk = (n: GedcomSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const { startOffset, endOffset } = spanOf(n);
      diagnostics.push({
        code: GedcomErrorCode.PARSE_ERROR.code,
        rule: GedcomErrorCode.PARSE_ERROR.rule,
        severity: GedcomErrorCode.PARSE_ERROR.severity,
        message: GedcomErrorCode.PARSE_ERROR.message(textOf(n, sourceText).trim().slice(0, 32)),
        startOffset,
        endOffset,
      });
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  const hasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (hasErr && !diagnostics.some((d) => d.code === GedcomErrorCode.PARSE_ERROR.code)) {
    const { startOffset, endOffset } = spanOf(rootNode);
    diagnostics.push({
      code: GedcomErrorCode.PARSE_ERROR.code,
      rule: GedcomErrorCode.PARSE_ERROR.rule,
      severity: GedcomErrorCode.PARSE_ERROR.severity,
      message: GedcomErrorCode.PARSE_ERROR.message("document"),
      startOffset,
      endOffset,
    });
  }
}

interface IndiInfo {
  readonly xref: string;
  readonly name?: string | undefined;
  readonly birthDate?: ParsedGedcomDate | undefined;
  readonly birthLine?: ParsedGedcomLine | undefined;
  readonly defLine: ParsedGedcomLine;
}

interface FamInfo {
  readonly xref: string;
  readonly parents: Array<{ xref: string; line: ParsedGedcomLine }>;
  readonly children: Array<{ xref: string; line: ParsedGedcomLine }>;
  readonly defLine: ParsedGedcomLine;
}

function validateGedcomRecords(source: string, diagnostics: GedcomLintDiagnostic[]): void {
  const lines = parseGedcomLines(source);
  const definedXrefs = new Map<string, ParsedGedcomLine>();
  const indis = new Map<string, IndiInfo>();
  const fams = new Map<string, FamInfo>();

  let hasHead = false;
  let hasTrlr = false;

  // Pass 1: collect level-0 definitions, HEAD/TRLR, and birth dates
  let currentLevel0: ParsedGedcomLine | null = null;
  let inBirt = false;

  for (const line of lines) {
    if (line.level === 0) {
      currentLevel0 = line;
      inBirt = false;
      if (line.tag === "HEAD") hasHead = true;
      if (line.tag === "TRLR") hasTrlr = true;
      if (line.xref) {
        definedXrefs.set(line.xref, line);
        if (line.tag === "INDI") {
          indis.set(line.xref, { xref: line.xref, defLine: line });
        } else if (line.tag === "FAM") {
          fams.set(line.xref, { xref: line.xref, parents: [], children: [], defLine: line });
        }
      }
      continue;
    }

    if (!currentLevel0?.xref) continue;

    if (currentLevel0.tag === "INDI") {
      const indi = indis.get(currentLevel0.xref);
      if (!indi) continue;
      if (line.level === 1) {
        inBirt = line.tag === "BIRT";
        if (line.tag === "NAME" && !indi.name) {
          indis.set(currentLevel0.xref, { ...indi, name: line.value });
        }
      } else if (line.level === 2 && inBirt && line.tag === "DATE" && !indi.birthDate) {
        const parsedDate = parseGedcomDate(line.value);
        if (parsedDate) {
          indis.set(currentLevel0.xref, { ...indi, birthDate: parsedDate, birthLine: line });
        }
      }
    } else if (currentLevel0.tag === "FAM" && line.level === 1) {
      const fam = fams.get(currentLevel0.xref);
      if (!fam) continue;
      if ((line.tag === "HUSB" || line.tag === "WIFE") && XREF_EXACT_RE.test(line.value)) {
        fam.parents.push({ xref: line.value, line });
      } else if (line.tag === "CHIL" && XREF_EXACT_RE.test(line.value)) {
        fam.children.push({ xref: line.value, line });
      }
    }
  }

  // 1. Check HEAD and TRLR
  if (!hasHead) {
    const first = lines[0];
    diagnostics.push({
      code: GedcomErrorCode.MISSING_HEADER_OR_TRAILER.code,
      rule: GedcomErrorCode.MISSING_HEADER_OR_TRAILER.rule,
      severity: GedcomErrorCode.MISSING_HEADER_OR_TRAILER.severity,
      message: GedcomErrorCode.MISSING_HEADER_OR_TRAILER.message("HEAD"),
      startOffset: first?.startOffset ?? 0,
      endOffset: first?.endOffset ?? 0,
      line: first?.lineNumber ?? 1,
    });
  }
  if (!hasTrlr) {
    const last = lines[lines.length - 1];
    diagnostics.push({
      code: GedcomErrorCode.MISSING_HEADER_OR_TRAILER.code,
      rule: GedcomErrorCode.MISSING_HEADER_OR_TRAILER.rule,
      severity: GedcomErrorCode.MISSING_HEADER_OR_TRAILER.severity,
      message: GedcomErrorCode.MISSING_HEADER_OR_TRAILER.message("TRLR"),
      startOffset: last?.startOffset ?? source.length,
      endOffset: last?.endOffset ?? source.length,
      line: last?.lineNumber,
    });
  }

  // 2. Check broken @XREF@ pointers
  for (const line of lines) {
    if (XREF_EXACT_RE.test(line.value) && !definedXrefs.has(line.value)) {
      diagnostics.push({
        code: GedcomErrorCode.BROKEN_XREF.code,
        rule: GedcomErrorCode.BROKEN_XREF.rule,
        severity: GedcomErrorCode.BROKEN_XREF.severity,
        message: GedcomErrorCode.BROKEN_XREF.message(line.value, line.tag),
        startOffset: line.startOffset,
        endOffset: line.endOffset,
        line: line.lineNumber,
      });
    }
  }

  // 3. Build parent -> child adjacency graph and check cycles & chronological anachronisms
  const childrenOf = new Map<string, Array<{ child: string; line: ParsedGedcomLine }>>();
  for (const fam of fams.values()) {
    for (const parent of fam.parents) {
      let list = childrenOf.get(parent.xref);
      if (!list) {
        list = [];
        childrenOf.set(parent.xref, list);
      }
      for (const child of fam.children) {
        list.push({ child: child.xref, line: child.line });
      }
    }
  }

  // Detect ancestor cycles via DFS
  const color = new Map<string, 0 | 1 | 2>(); // 0=unvisited, 1=visiting, 2=done
  const stack: string[] = [];
  const reportedCycles = new Set<string>();

  const dfs = (u: string): void => {
    color.set(u, 1);
    stack.push(u);
    for (const edge of childrenOf.get(u) ?? []) {
      const v = edge.child;
      const c = color.get(v) ?? 0;
      if (c === 1) {
        const idx = stack.indexOf(v);
        const cycle = [...stack.slice(idx), v];
        const key = [...cycle].sort().join("|");
        if (!reportedCycles.has(key)) {
          reportedCycles.add(key);
          diagnostics.push({
            code: GedcomErrorCode.ANCESTOR_CYCLE.code,
            rule: GedcomErrorCode.ANCESTOR_CYCLE.rule,
            severity: GedcomErrorCode.ANCESTOR_CYCLE.severity,
            message: GedcomErrorCode.ANCESTOR_CYCLE.message(cycle.join(" -> ")),
            startOffset: edge.line.startOffset,
            endOffset: edge.line.endOffset,
            line: edge.line.lineNumber,
          });
        }
      } else if (c === 0) {
        dfs(v);
      }
    }
    stack.pop();
    color.set(u, 2);
  };

  for (const indiXref of childrenOf.keys()) {
    if ((color.get(indiXref) ?? 0) === 0) {
      dfs(indiXref);
    }
  }

  // Detect child-born-before-parent chronological anachronisms
  const checkedAnachronisms = new Set<string>();
  for (const fam of fams.values()) {
    for (const parentEdge of fam.parents) {
      const parent = indis.get(parentEdge.xref);
      if (!parent?.birthDate) continue;
      for (const childEdge of fam.children) {
        const child = indis.get(childEdge.xref);
        if (!child?.birthDate) continue;
        if (child.birthDate.scalar < parent.birthDate.scalar) {
          const key = `${parent.xref}->${child.xref}`;
          if (checkedAnachronisms.has(key)) continue;
          checkedAnachronisms.add(key);
          const diagLine = child.birthLine ?? childEdge.line;
          diagnostics.push({
            code: GedcomErrorCode.CHRONOLOGICAL_ANACHRONISM.code,
            rule: GedcomErrorCode.CHRONOLOGICAL_ANACHRONISM.rule,
            severity: GedcomErrorCode.CHRONOLOGICAL_ANACHRONISM.severity,
            message: GedcomErrorCode.CHRONOLOGICAL_ANACHRONISM.message(
              child.xref,
              child.birthDate.raw,
              parent.xref,
              parent.birthDate.raw,
            ),
            startOffset: diagLine.startOffset,
            endOffset: diagLine.endOffset,
            line: diagLine.lineNumber,
          });
        }
      }
    }
  }
}

/**
 * Lints a parsed GEDCOM CST document.
 */
export function lintGedcomDocument(rootNode: GedcomSyntaxNode, sourceText?: string): GedcomLintDiagnostic[] {
  const diagnostics: GedcomLintDiagnostic[] = [];
  collectParseErrors(rootNode, sourceText, diagnostics);
  const resolved = sourceText ?? textOf(rootNode);
  validateGedcomRecords(resolved, diagnostics);
  return diagnostics;
}

/**
 * Pure-source GEDCOM linter usable when no pre-parsed CST is supplied.
 */
export function lintGedcomSource(sourceText: string): GedcomLintDiagnostic[] {
  const diagnostics: GedcomLintDiagnostic[] = [];
  validateGedcomRecords(sourceText, diagnostics);
  return diagnostics;
}
