// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  cstToTeiDocument,
  getAttr,
  parseTeiXml,
  spanOf,
  type GenericSyntaxNode,
  type TeiDocumentModel,
  type TeiElementNode,
} from "./ast.js";
import { TeiErrorCode } from "./errors.js";

export interface TeiLintDiagnostic {
  readonly code: number;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface TeiLintOptions {
  /** Require a `<teiHeader>` in TEI documents (default: true). */
  requireTeiHeader?: boolean | undefined;
}

const POINTER_ATTRS = new Set(["ref", "target"]);
const NUMERIC_GAP_ATTRS = new Set(["quantity", "atLeast", "atMost"]);

function isPositiveNumericAttr(raw: string): boolean {
  const trimmed = raw.trim();
  if (!/^(?:\d+(?:\.\d+)?|\.\d+)$/.test(trimmed)) return false;
  const num = Number(trimmed);
  return Number.isFinite(num) && num > 0;
}

/**
 * Core semantic linter operating on a `TeiDocumentModel`.
 */
export function lintTeiModel(doc: TeiDocumentModel, options: TeiLintOptions = {}): TeiLintDiagnostic[] {
  const diagnostics: TeiLintDiagnostic[] = [];
  const requireTeiHeader = options.requireTeiHeader ?? true;

  for (const err of doc.parseErrors) {
    diagnostics.push({
      code: TeiErrorCode.PARSE_ERROR.code,
      rule: TeiErrorCode.PARSE_ERROR.rule,
      severity: TeiErrorCode.PARSE_ERROR.severity,
      message: err.message,
      startOffset: err.startOffset,
      endOffset: err.endOffset,
    });
  }

  // Pass 1: Collect declared xml:id / id symbols, declared <witness> sigla, and <teiHeader> presence
  const declaredIds = new Set<string>();
  const declaredWitnesses = new Set<string>();
  let hasTeiHeader = false;
  let hasTeiOrTextRoot = false;

  const collectDecls = (el: TeiElementNode): void => {
    const idAttr = getAttr(el, "xml:id") ?? getAttr(el, "id");
    if (idAttr && idAttr.value.trim().length > 0) {
      const idVal = idAttr.value.trim();
      declaredIds.add(idVal);
      if (el.localName === "witness") {
        declaredWitnesses.add(idVal);
      }
    }
    if (el.localName === "teiHeader") {
      hasTeiHeader = true;
    }
    if (el.localName === "TEI" || el.localName === "text") {
      hasTeiOrTextRoot = true;
    }
    for (const ch of el.children) {
      if (ch.kind === "element") collectDecls(ch);
    }
  };

  for (const root of doc.roots) {
    collectDecls(root);
  }

  // Check missing <teiHeader>
  if (requireTeiHeader) {
    let emittedMissingHeader = false;
    for (const root of doc.roots) {
      if (root.localName === "TEI") {
        const directHeader = root.children.some((c) => c.kind === "element" && c.localName === "teiHeader");
        if (!directHeader) {
          emittedMissingHeader = true;
          diagnostics.push({
            code: TeiErrorCode.MISSING_TEI_HEADER.code,
            rule: TeiErrorCode.MISSING_TEI_HEADER.rule,
            severity: TeiErrorCode.MISSING_TEI_HEADER.severity,
            message: TeiErrorCode.MISSING_TEI_HEADER.message(),
            startOffset: root.startOffset,
            endOffset: root.openTagEndOffset,
          });
        }
      }
    }
    if (!emittedMissingHeader && hasTeiOrTextRoot && !hasTeiHeader && doc.roots.length > 0) {
      const firstRoot = doc.roots[0]!;
      diagnostics.push({
        code: TeiErrorCode.MISSING_TEI_HEADER.code,
        rule: TeiErrorCode.MISSING_TEI_HEADER.rule,
        severity: TeiErrorCode.MISSING_TEI_HEADER.severity,
        message: TeiErrorCode.MISSING_TEI_HEADER.message(),
        startOffset: firstRoot.startOffset,
        endOffset: firstRoot.openTagEndOffset,
      });
    }
  }

  // Pass 2: Validate tags, @wit, @ref/@target, <app>, and <gap>
  const validateEl = (el: TeiElementNode): void => {
    if (!el.selfClosing && el.closeTagName !== undefined && el.closeTagName !== el.tagName) {
      diagnostics.push({
        code: TeiErrorCode.MISMATCHED_TAG.code,
        rule: TeiErrorCode.MISMATCHED_TAG.rule,
        severity: TeiErrorCode.MISMATCHED_TAG.severity,
        message: TeiErrorCode.MISMATCHED_TAG.message(el.tagName, el.closeTagName),
        startOffset: el.startOffset,
        endOffset: el.endOffset,
      });
    }

    for (const attr of el.attributes) {
      if (attr.name === "wit") {
        const sigla = attr.value
          .trim()
          .split(/\s+/)
          .filter((t) => t.length > 0);
        for (const rawSiglum of sigla) {
          const normalized = rawSiglum.startsWith("#") ? rawSiglum.slice(1) : rawSiglum;
          if (normalized.length === 0 || !declaredWitnesses.has(normalized)) {
            diagnostics.push({
              code: TeiErrorCode.UNDECLARED_WITNESS.code,
              rule: TeiErrorCode.UNDECLARED_WITNESS.rule,
              severity: TeiErrorCode.UNDECLARED_WITNESS.severity,
              message: TeiErrorCode.UNDECLARED_WITNESS.message(rawSiglum),
              startOffset: attr.valueStartOffset,
              endOffset: attr.valueEndOffset,
            });
          }
        }
      } else if (POINTER_ATTRS.has(attr.name)) {
        const refs = attr.value
          .trim()
          .split(/\s+/)
          .filter((t) => t.length > 0);
        for (const ref of refs) {
          if (ref.startsWith("#")) {
            const targetId = ref.slice(1);
            if (targetId.length === 0 || !declaredIds.has(targetId)) {
              diagnostics.push({
                code: TeiErrorCode.BROKEN_REFERENCE.code,
                rule: TeiErrorCode.BROKEN_REFERENCE.rule,
                severity: TeiErrorCode.BROKEN_REFERENCE.severity,
                message: TeiErrorCode.BROKEN_REFERENCE.message(targetId, attr.name),
                startOffset: attr.valueStartOffset,
                endOffset: attr.valueEndOffset,
              });
            }
          }
        }
      } else if (el.localName === "gap" && NUMERIC_GAP_ATTRS.has(attr.name)) {
        if (!isPositiveNumericAttr(attr.value)) {
          diagnostics.push({
            code: TeiErrorCode.INVALID_GAP_ATTRIBUTE.code,
            rule: TeiErrorCode.INVALID_GAP_ATTRIBUTE.rule,
            severity: TeiErrorCode.INVALID_GAP_ATTRIBUTE.severity,
            message: TeiErrorCode.INVALID_GAP_ATTRIBUTE.message(attr.name, attr.value),
            startOffset: attr.startOffset,
            endOffset: attr.endOffset,
          });
        }
      }
    }

    if (el.localName === "app") {
      const hasReading = el.children.some(
        (c) => c.kind === "element" && (c.localName === "lem" || c.localName === "rdg"),
      );
      if (!hasReading) {
        diagnostics.push({
          code: TeiErrorCode.EMPTY_APP.code,
          rule: TeiErrorCode.EMPTY_APP.rule,
          severity: TeiErrorCode.EMPTY_APP.severity,
          message: TeiErrorCode.EMPTY_APP.message(),
          startOffset: el.startOffset,
          endOffset: el.endOffset,
        });
      }
    }

    for (const ch of el.children) {
      if (ch.kind === "element") validateEl(ch);
    }
  };

  for (const root of doc.roots) {
    validateEl(root);
  }

  return diagnostics;
}

/**
 * Runs static semantic lints over a parsed `@modelscript/tei` WASM GLR CST:
 * - `T1001`: XML / TEI syntax error
 * - `T1002`: Mismatched opening and closing XML tag names
 * - `T2001`: Undeclared witness siglum in `@wit`
 * - `T2002`: Broken `#id` internal pointer in `@ref` or `@target`
 * - `T3001`: Missing required `<teiHeader>` in `<TEI>`
 * - `T3002`: Empty `<app>` critical apparatus entry
 * - `T4001`: Invalid `<gap>` attributes (negative or non-numeric `@quantity`, `@atLeast`, `@atMost`)
 */
export function lintTeiDocument(
  rootNode: GenericSyntaxNode,
  sourceText?: string,
  options: TeiLintOptions = {},
): TeiLintDiagnostic[] {
  const model = cstToTeiDocument(rootNode, sourceText);
  const diagnostics = lintTeiModel(model, options);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && !diagnostics.some((d) => d.code === TeiErrorCode.PARSE_ERROR.code)) {
    diagnostics.unshift({
      code: TeiErrorCode.PARSE_ERROR.code,
      rule: TeiErrorCode.PARSE_ERROR.rule,
      severity: TeiErrorCode.PARSE_ERROR.severity,
      message: "TEI XML syntax error in document.",
      ...spanOf(rootNode),
    });
  }

  return diagnostics;
}

/**
 * Convenience wrapper that parses raw TEI/EpiDoc XML source and runs `lintTeiModel`.
 */
export function lintTeiSource(source: string, options: TeiLintOptions = {}): TeiLintDiagnostic[] {
  return lintTeiModel(parseTeiXml(source), options);
}
