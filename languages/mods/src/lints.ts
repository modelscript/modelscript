// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  childElements,
  collectElementText,
  cstToModsDocument,
  getAttr,
  MODS_MARC_RELATOR_CODES,
  MODS_MARC_RELATOR_TERMS,
  parseModsXml,
  type GenericSyntaxNode,
  type ModsDocumentModel,
  type ModsElementNode,
} from "./ast.js";
import { ModsErrorCode } from "./errors.js";

export interface ModsLintDiagnostic {
  readonly code: number;
  readonly id: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

const RELATOR_CODE_SET = new Set<string>(MODS_MARC_RELATOR_CODES);
const RELATOR_TERM_SET = new Set<string>(MODS_MARC_RELATOR_TERMS);

/**
 * Core semantic linter operating on a `ModsDocumentModel`.
 */
export function lintModsModel(doc: ModsDocumentModel): ModsLintDiagnostic[] {
  const diagnostics: ModsLintDiagnostic[] = [];

  for (const err of doc.parseErrors) {
    diagnostics.push({
      code: ModsErrorCode.PARSE_ERROR.code,
      id: ModsErrorCode.PARSE_ERROR.id,
      rule: ModsErrorCode.PARSE_ERROR.rule,
      severity: ModsErrorCode.PARSE_ERROR.severity,
      message: err.message,
      startOffset: err.startOffset,
      endOffset: err.endOffset,
    });
  }

  for (const mis of doc.mismatchedTags) {
    diagnostics.push({
      code: ModsErrorCode.MISMATCHED_TAG.code,
      id: ModsErrorCode.MISMATCHED_TAG.id,
      rule: ModsErrorCode.MISMATCHED_TAG.rule,
      severity: ModsErrorCode.MISMATCHED_TAG.severity,
      message: ModsErrorCode.MISMATCHED_TAG.message(mis.openName || "?", mis.closeName),
      startOffset: mis.startOffset,
      endOffset: mis.endOffset,
    });
  }

  const visitElement = (el: ModsElementNode): void => {
    if (!el.selfClosing && el.closeTagName !== undefined && el.closeTagName !== el.tagName) {
      diagnostics.push({
        code: ModsErrorCode.MISMATCHED_TAG.code,
        id: ModsErrorCode.MISMATCHED_TAG.id,
        rule: ModsErrorCode.MISMATCHED_TAG.rule,
        severity: ModsErrorCode.MISMATCHED_TAG.severity,
        message: ModsErrorCode.MISMATCHED_TAG.message(el.tagName, el.closeTagName),
        startOffset: el.startOffset,
        endOffset: el.endOffset,
      });
    }

    const kids = childElements(el);

    if (el.localName === "mods") {
      const titleInfos = kids.filter((k) => k.localName === "titleInfo");
      if (titleInfos.length === 0) {
        diagnostics.push({
          code: ModsErrorCode.MISSING_TITLE_INFO.code,
          id: ModsErrorCode.MISSING_TITLE_INFO.id,
          rule: ModsErrorCode.MISSING_TITLE_INFO.rule,
          severity: ModsErrorCode.MISSING_TITLE_INFO.severity,
          message: ModsErrorCode.MISSING_TITLE_INFO.message(),
          startOffset: el.startOffset,
          endOffset: el.openTagEndOffset,
        });
      } else {
        for (const ti of titleInfos) {
          const tiKids = childElements(ti);
          const titleEl = tiKids.find((k) => k.localName === "title");
          if (!titleEl || collectElementText(titleEl).length === 0) {
            diagnostics.push({
              code: ModsErrorCode.MISSING_TITLE.code,
              id: ModsErrorCode.MISSING_TITLE.id,
              rule: ModsErrorCode.MISSING_TITLE.rule,
              severity: ModsErrorCode.MISSING_TITLE.severity,
              message: ModsErrorCode.MISSING_TITLE.message(),
              startOffset: ti.startOffset,
              endOffset: ti.openTagEndOffset,
            });
          }
        }
      }
    }

    if (el.localName === "roleTerm") {
      const typeAttr = getAttr(el, "type")?.value.trim();
      const rawVal = collectElementText(el).trim().toLowerCase();

      if (typeAttr !== undefined && typeAttr !== "text" && typeAttr !== "code") {
        diagnostics.push({
          code: ModsErrorCode.INVALID_ROLE_TERM.code,
          id: ModsErrorCode.INVALID_ROLE_TERM.id,
          rule: ModsErrorCode.INVALID_ROLE_TERM.rule,
          severity: ModsErrorCode.INVALID_ROLE_TERM.severity,
          message: ModsErrorCode.INVALID_ROLE_TERM.message(`invalid @type='${typeAttr}' (expected 'text' or 'code')`),
          startOffset: el.startOffset,
          endOffset: el.endOffset,
        });
      } else if (rawVal.length === 0) {
        diagnostics.push({
          code: ModsErrorCode.INVALID_ROLE_TERM.code,
          id: ModsErrorCode.INVALID_ROLE_TERM.id,
          rule: ModsErrorCode.INVALID_ROLE_TERM.rule,
          severity: ModsErrorCode.INVALID_ROLE_TERM.severity,
          message: ModsErrorCode.INVALID_ROLE_TERM.message("empty role value"),
          startOffset: el.startOffset,
          endOffset: el.endOffset,
        });
      } else if (typeAttr === "code" && !RELATOR_CODE_SET.has(rawVal)) {
        diagnostics.push({
          code: ModsErrorCode.INVALID_ROLE_TERM.code,
          id: ModsErrorCode.INVALID_ROLE_TERM.id,
          rule: ModsErrorCode.INVALID_ROLE_TERM.rule,
          severity: ModsErrorCode.INVALID_ROLE_TERM.severity,
          message: ModsErrorCode.INVALID_ROLE_TERM.message(`unrecognized MARC relator code '${rawVal}'`),
          startOffset: el.startOffset,
          endOffset: el.endOffset,
        });
      } else if (typeAttr === "text" && !RELATOR_TERM_SET.has(rawVal)) {
        diagnostics.push({
          code: ModsErrorCode.INVALID_ROLE_TERM.code,
          id: ModsErrorCode.INVALID_ROLE_TERM.id,
          rule: ModsErrorCode.INVALID_ROLE_TERM.rule,
          severity: ModsErrorCode.INVALID_ROLE_TERM.severity,
          message: ModsErrorCode.INVALID_ROLE_TERM.message(`unrecognized MARC relator term '${rawVal}'`),
          startOffset: el.startOffset,
          endOffset: el.endOffset,
        });
      } else if (typeAttr === undefined && !RELATOR_CODE_SET.has(rawVal) && !RELATOR_TERM_SET.has(rawVal)) {
        diagnostics.push({
          code: ModsErrorCode.INVALID_ROLE_TERM.code,
          id: ModsErrorCode.INVALID_ROLE_TERM.id,
          rule: ModsErrorCode.INVALID_ROLE_TERM.rule,
          severity: ModsErrorCode.INVALID_ROLE_TERM.severity,
          message: ModsErrorCode.INVALID_ROLE_TERM.message(`unrecognized role '${rawVal}'`),
          startOffset: el.startOffset,
          endOffset: el.endOffset,
        });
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
 * Lints a parsed `@modelscript/mods` WASM GLR CST root node.
 */
export function lintModsDocument(rootNode: GenericSyntaxNode, sourceText?: string): ModsLintDiagnostic[] {
  const cstDoc = cstToModsDocument(rootNode, sourceText);
  if (sourceText !== undefined) {
    const tsDoc = parseModsXml(sourceText);
    if (cstDoc.parseErrors.length === 0 && tsDoc.mismatchedTags.length > 0) {
      return lintModsModel({
        roots: cstDoc.roots,
        parseErrors: cstDoc.parseErrors,
        mismatchedTags: tsDoc.mismatchedTags,
      });
    }
  }
  return lintModsModel(cstDoc);
}

/**
 * Parses and lints raw MODS XML source text.
 */
export function lintModsSource(sourceText: string): ModsLintDiagnostic[] {
  return lintModsModel(parseModsXml(sourceText));
}
