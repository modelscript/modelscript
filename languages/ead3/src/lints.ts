// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  cstToEad3Document,
  EAD3_COMPONENT_TAGS,
  EAD3_LEVEL_VALUES,
  getAttr,
  parseEad3Xml,
  type Ead3DocumentModel,
  type Ead3ElementNode,
  type GenericSyntaxNode,
} from "./ast.js";
import { Ead3ErrorCode } from "./errors.js";

export interface Ead3LintDiagnostic {
  readonly code: number;
  readonly id: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

const LEVEL_SET = new Set<string>(EAD3_LEVEL_VALUES);

function childElements(el: Ead3ElementNode): Ead3ElementNode[] {
  return el.children.filter((c): c is Ead3ElementNode => c.kind === "element");
}

/**
 * Core semantic linter operating on an `Ead3DocumentModel`.
 */
export function lintEad3Model(doc: Ead3DocumentModel): Ead3LintDiagnostic[] {
  const diagnostics: Ead3LintDiagnostic[] = [];

  for (const err of doc.parseErrors) {
    diagnostics.push({
      code: Ead3ErrorCode.PARSE_ERROR.code,
      id: Ead3ErrorCode.PARSE_ERROR.id,
      rule: Ead3ErrorCode.PARSE_ERROR.rule,
      severity: Ead3ErrorCode.PARSE_ERROR.severity,
      message: err.message,
      startOffset: err.startOffset,
      endOffset: err.endOffset,
    });
  }

  for (const mis of doc.mismatchedTags) {
    diagnostics.push({
      code: Ead3ErrorCode.MISMATCHED_TAG.code,
      id: Ead3ErrorCode.MISMATCHED_TAG.id,
      rule: Ead3ErrorCode.MISMATCHED_TAG.rule,
      severity: Ead3ErrorCode.MISMATCHED_TAG.severity,
      message: Ead3ErrorCode.MISMATCHED_TAG.message(mis.openName || "?", mis.closeName),
      startOffset: mis.startOffset,
      endOffset: mis.endOffset,
    });
  }

  const visitElement = (el: Ead3ElementNode): void => {
    if (!el.selfClosing && el.closeTagName !== undefined && el.closeTagName !== el.tagName) {
      diagnostics.push({
        code: Ead3ErrorCode.MISMATCHED_TAG.code,
        id: Ead3ErrorCode.MISMATCHED_TAG.id,
        rule: Ead3ErrorCode.MISMATCHED_TAG.rule,
        severity: Ead3ErrorCode.MISMATCHED_TAG.severity,
        message: Ead3ErrorCode.MISMATCHED_TAG.message(el.tagName, el.closeTagName),
        startOffset: el.startOffset,
        endOffset: el.endOffset,
      });
    }

    const kids = childElements(el);

    if (el.localName === "ead") {
      const hasControl = kids.some((k) => k.localName === "control");
      const hasArchdesc = kids.some((k) => k.localName === "archdesc");
      if (!hasControl) {
        diagnostics.push({
          code: Ead3ErrorCode.MISSING_CONTROL.code,
          id: Ead3ErrorCode.MISSING_CONTROL.id,
          rule: Ead3ErrorCode.MISSING_CONTROL.rule,
          severity: Ead3ErrorCode.MISSING_CONTROL.severity,
          message: Ead3ErrorCode.MISSING_CONTROL.message(),
          startOffset: el.startOffset,
          endOffset: el.openTagEndOffset,
        });
      }
      if (!hasArchdesc) {
        diagnostics.push({
          code: Ead3ErrorCode.MISSING_ARCHDESC.code,
          id: Ead3ErrorCode.MISSING_ARCHDESC.id,
          rule: Ead3ErrorCode.MISSING_ARCHDESC.rule,
          severity: Ead3ErrorCode.MISSING_ARCHDESC.severity,
          message: Ead3ErrorCode.MISSING_ARCHDESC.message(),
          startOffset: el.startOffset,
          endOffset: el.openTagEndOffset,
        });
      }
    }

    if (el.localName === "archdesc" || EAD3_COMPONENT_TAGS.has(el.localName)) {
      const levelAttr = getAttr(el, "level");
      if (levelAttr) {
        const val = levelAttr.value.trim();
        if (!LEVEL_SET.has(val)) {
          diagnostics.push({
            code: Ead3ErrorCode.INVALID_LEVEL.code,
            id: Ead3ErrorCode.INVALID_LEVEL.id,
            rule: Ead3ErrorCode.INVALID_LEVEL.rule,
            severity: Ead3ErrorCode.INVALID_LEVEL.severity,
            message: Ead3ErrorCode.INVALID_LEVEL.message(el.localName, val, EAD3_LEVEL_VALUES),
            startOffset: levelAttr.valueStartOffset,
            endOffset: levelAttr.valueEndOffset,
          });
        }
      }

      const didEl = kids.find((k) => k.localName === "did");
      if (!didEl) {
        diagnostics.push({
          code: Ead3ErrorCode.MISSING_DID.code,
          id: Ead3ErrorCode.MISSING_DID.id,
          rule: Ead3ErrorCode.MISSING_DID.rule,
          severity: Ead3ErrorCode.MISSING_DID.severity,
          message: Ead3ErrorCode.MISSING_DID.message(el.localName),
          startOffset: el.startOffset,
          endOffset: el.openTagEndOffset,
        });
      } else {
        const didKids = childElements(didEl);
        const hasUnittitle = didKids.some((k) => k.localName === "unittitle");
        if (!hasUnittitle) {
          diagnostics.push({
            code: Ead3ErrorCode.MISSING_UNITTITLE.code,
            id: Ead3ErrorCode.MISSING_UNITTITLE.id,
            rule: Ead3ErrorCode.MISSING_UNITTITLE.rule,
            severity: Ead3ErrorCode.MISSING_UNITTITLE.severity,
            message: Ead3ErrorCode.MISSING_UNITTITLE.message(el.localName),
            startOffset: didEl.startOffset,
            endOffset: didEl.openTagEndOffset,
          });
        }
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
 * Lints a parsed `@modelscript/ead3` WASM GLR CST root node.
 */
export function lintEad3Document(rootNode: GenericSyntaxNode, sourceText?: string): Ead3LintDiagnostic[] {
  const cstDoc = cstToEad3Document(rootNode, sourceText);
  if (sourceText !== undefined) {
    // Also detect mismatched XML closing tags accurately via lossless offset parser
    const tsDoc = parseEad3Xml(sourceText);
    if (cstDoc.parseErrors.length === 0 && tsDoc.mismatchedTags.length > 0) {
      return lintEad3Model({
        roots: cstDoc.roots,
        parseErrors: cstDoc.parseErrors,
        mismatchedTags: tsDoc.mismatchedTags,
      });
    }
  }
  return lintEad3Model(cstDoc);
}

/**
 * Parses and lints raw EAD3 XML source text.
 */
export function lintEad3Source(sourceText: string): Ead3LintDiagnostic[] {
  return lintEad3Model(parseEad3Xml(sourceText));
}
