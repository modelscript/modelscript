// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectElementText,
  cstToEacCpfDocument,
  EAC_CPF_ENTITY_TYPES,
  getAttr,
  parseEacCpfXml,
  type EacCpfDocumentModel,
  type EacCpfElementNode,
  type GenericSyntaxNode,
} from "./ast.js";
import { EacCpfErrorCode } from "./errors.js";

export interface EacCpfLintDiagnostic {
  readonly code: number;
  readonly id: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

const ENTITY_TYPE_SET = new Set<string>(EAC_CPF_ENTITY_TYPES);

function childElements(el: EacCpfElementNode): EacCpfElementNode[] {
  return el.children.filter((c): c is EacCpfElementNode => c.kind === "element");
}

interface ParsedIsoDate {
  readonly year: number;
  readonly month?: number;
  readonly day?: number;
}

function parseComparableDate(raw: string): ParsedIsoDate | null {
  const trimmed = raw.trim();
  const m = /^(-?\d{1,5})(?:-(\d{2})(?:-(\d{2}))?)?$/.exec(trimmed);
  if (!m) return null;
  const year = Number.parseInt(m[1]!, 10);
  const month = m[2] ? Number.parseInt(m[2], 10) : undefined;
  const day = m[3] ? Number.parseInt(m[3], 10) : undefined;
  return {
    year,
    ...(month !== undefined ? { month } : {}),
    ...(day !== undefined ? { day } : {}),
  };
}

function isFromDateLaterThanToDate(fromRaw: string, toRaw: string): boolean {
  const from = parseComparableDate(fromRaw);
  const to = parseComparableDate(toRaw);
  if (!from || !to) return false;
  if (from.year !== to.year) return from.year > to.year;
  if (from.month !== undefined && to.month !== undefined && from.month !== to.month) {
    return from.month > to.month;
  }
  if (from.day !== undefined && to.day !== undefined && from.day !== to.day) {
    return from.day > to.day;
  }
  return false;
}

function extractDateString(el: EacCpfElementNode): string {
  const stdAttr = getAttr(el, "standardDate");
  if (stdAttr && stdAttr.value.trim().length > 0) {
    return stdAttr.value.trim();
  }
  return collectElementText(el);
}

/**
 * Core semantic linter operating on an `EacCpfDocumentModel`.
 */
export function lintEacCpfModel(doc: EacCpfDocumentModel): EacCpfLintDiagnostic[] {
  const diagnostics: EacCpfLintDiagnostic[] = [];

  for (const err of doc.parseErrors) {
    diagnostics.push({
      code: EacCpfErrorCode.PARSE_ERROR.code,
      id: EacCpfErrorCode.PARSE_ERROR.id,
      rule: EacCpfErrorCode.PARSE_ERROR.rule,
      severity: EacCpfErrorCode.PARSE_ERROR.severity,
      message: err.message,
      startOffset: err.startOffset,
      endOffset: err.endOffset,
    });
  }

  for (const mis of doc.mismatchedTags) {
    diagnostics.push({
      code: EacCpfErrorCode.MISMATCHED_TAG.code,
      id: EacCpfErrorCode.MISMATCHED_TAG.id,
      rule: EacCpfErrorCode.MISMATCHED_TAG.rule,
      severity: EacCpfErrorCode.MISMATCHED_TAG.severity,
      message: EacCpfErrorCode.MISMATCHED_TAG.message(mis.openName || "?", mis.closeName),
      startOffset: mis.startOffset,
      endOffset: mis.endOffset,
    });
  }

  const checkDateRangeContainer = (container: EacCpfElementNode): void => {
    const kids = childElements(container);
    const fromEl = kids.find((k) => k.localName === "fromDate");
    const toEl = kids.find((k) => k.localName === "toDate");
    if (fromEl && toEl) {
      const fromStr = extractDateString(fromEl);
      const toStr = extractDateString(toEl);
      if (fromStr && toStr && isFromDateLaterThanToDate(fromStr, toStr)) {
        diagnostics.push({
          code: EacCpfErrorCode.INVERTED_EXIST_DATES.code,
          id: EacCpfErrorCode.INVERTED_EXIST_DATES.id,
          rule: EacCpfErrorCode.INVERTED_EXIST_DATES.rule,
          severity: EacCpfErrorCode.INVERTED_EXIST_DATES.severity,
          message: EacCpfErrorCode.INVERTED_EXIST_DATES.message(fromStr, toStr),
          startOffset: container.startOffset,
          endOffset: container.endOffset,
        });
      }
    }
  };

  const visitElement = (el: EacCpfElementNode): void => {
    if (!el.selfClosing && el.closeTagName !== undefined && el.closeTagName !== el.tagName) {
      diagnostics.push({
        code: EacCpfErrorCode.MISMATCHED_TAG.code,
        id: EacCpfErrorCode.MISMATCHED_TAG.id,
        rule: EacCpfErrorCode.MISMATCHED_TAG.rule,
        severity: EacCpfErrorCode.MISMATCHED_TAG.severity,
        message: EacCpfErrorCode.MISMATCHED_TAG.message(el.tagName, el.closeTagName),
        startOffset: el.startOffset,
        endOffset: el.endOffset,
      });
    }

    const kids = childElements(el);

    if (el.localName === "eac-cpf") {
      if (!kids.some((k) => k.localName === "control")) {
        diagnostics.push({
          code: EacCpfErrorCode.MISSING_CONTROL.code,
          id: EacCpfErrorCode.MISSING_CONTROL.id,
          rule: EacCpfErrorCode.MISSING_CONTROL.rule,
          severity: EacCpfErrorCode.MISSING_CONTROL.severity,
          message: EacCpfErrorCode.MISSING_CONTROL.message(),
          startOffset: el.startOffset,
          endOffset: el.openTagEndOffset,
        });
      }
      if (!kids.some((k) => k.localName === "cpfDescription")) {
        diagnostics.push({
          code: EacCpfErrorCode.MISSING_CPF_DESCRIPTION.code,
          id: EacCpfErrorCode.MISSING_CPF_DESCRIPTION.id,
          rule: EacCpfErrorCode.MISSING_CPF_DESCRIPTION.rule,
          severity: EacCpfErrorCode.MISSING_CPF_DESCRIPTION.severity,
          message: EacCpfErrorCode.MISSING_CPF_DESCRIPTION.message(),
          startOffset: el.startOffset,
          endOffset: el.openTagEndOffset,
        });
      }
    }

    if (el.localName === "cpfDescription") {
      if (!kids.some((k) => k.localName === "identity")) {
        diagnostics.push({
          code: EacCpfErrorCode.MISSING_IDENTITY.code,
          id: EacCpfErrorCode.MISSING_IDENTITY.id,
          rule: EacCpfErrorCode.MISSING_IDENTITY.rule,
          severity: EacCpfErrorCode.MISSING_IDENTITY.severity,
          message: EacCpfErrorCode.MISSING_IDENTITY.message(),
          startOffset: el.startOffset,
          endOffset: el.openTagEndOffset,
        });
      }
    }

    if (el.localName === "entityType") {
      const value = collectElementText(el);
      if (!ENTITY_TYPE_SET.has(value)) {
        diagnostics.push({
          code: EacCpfErrorCode.INVALID_ENTITY_TYPE.code,
          id: EacCpfErrorCode.INVALID_ENTITY_TYPE.id,
          rule: EacCpfErrorCode.INVALID_ENTITY_TYPE.rule,
          severity: EacCpfErrorCode.INVALID_ENTITY_TYPE.severity,
          message: EacCpfErrorCode.INVALID_ENTITY_TYPE.message(value, EAC_CPF_ENTITY_TYPES),
          startOffset: el.startOffset,
          endOffset: el.endOffset,
        });
      }
    }

    if (el.localName === "existDates") {
      const dateRanges = kids.filter((k) => k.localName === "dateRange");
      if (dateRanges.length > 0) {
        for (const dr of dateRanges) {
          checkDateRangeContainer(dr);
        }
      } else {
        checkDateRangeContainer(el);
      }
    }

    for (const child of kids) {
      visitElement(child);
    }
  };

  for (const root of doc.roots) {
    visitElement(root);
  }

  return diagnostics;
}

/**
 * Lints a parsed `@modelscript/eac-cpf` WASM GLR CST root node.
 */
export function lintEacCpfDocument(rootNode: GenericSyntaxNode, sourceText?: string): EacCpfLintDiagnostic[] {
  const cstDoc = cstToEacCpfDocument(rootNode, sourceText);
  if (sourceText !== undefined) {
    const tsDoc = parseEacCpfXml(sourceText);
    if (cstDoc.parseErrors.length === 0 && tsDoc.mismatchedTags.length > 0) {
      return lintEacCpfModel({
        roots: cstDoc.roots,
        parseErrors: cstDoc.parseErrors,
        mismatchedTags: tsDoc.mismatchedTags,
      });
    }
  }
  return lintEacCpfModel(cstDoc);
}

/**
 * Parses and lints raw EAC-CPF XML source text.
 */
export function lintEacCpfSource(sourceText: string): EacCpfLintDiagnostic[] {
  return lintEacCpfModel(parseEacCpfXml(sourceText));
}
