// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  cstToOntolexDocument,
  parseOntolexSource,
  spanOf,
  type GenericSyntaxNode,
  type OntolexDocument,
  type OntolexProperty,
} from "./ast.js";
import { OntolexErrorCode } from "./errors.js";

export interface OntolexLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

const BCP47_RE =
  /^(?:[a-zA-Z]{2,3}(?:-[a-zA-Z]{3}){0,3}(?:-[a-zA-Z]{4})?(?:-(?:[a-zA-Z]{2}|[0-9]{3}))?(?:-(?:[a-zA-Z0-9]{5,8}|[0-9][a-zA-Z0-9]{3}))*(?:-[0-9A-WY-Za-wy-z](?:-[a-zA-Z0-9]{2,8})+)*(?:-x(?:-[a-zA-Z0-9]{1,8})+)?|x(?:-[a-zA-Z0-9]{1,8})+)$/;

const SENSE_REF_KEYS = new Set([
  "subsense",
  "synonym",
  "antonym",
  "relatedSense",
  "senseRef",
  "targetSense",
  "broader",
  "narrower",
]);

/**
 * Checks whether a string is a valid BCP-47 language tag (RFC 5646).
 */
export function isValidBcp47Tag(tag: string): boolean {
  return BCP47_RE.test(tag.trim());
}

function checkPropertyLangTag(prop: OntolexProperty, diagnostics: OntolexLintDiagnostic[]): void {
  if (prop.value.lang !== undefined && !isValidBcp47Tag(prop.value.lang)) {
    diagnostics.push({
      code: OntolexErrorCode.INVALID_BCP47_TAG.code,
      rule: OntolexErrorCode.INVALID_BCP47_TAG.rule,
      severity: OntolexErrorCode.INVALID_BCP47_TAG.severity,
      message: OntolexErrorCode.INVALID_BCP47_TAG.message(prop.value.lang),
      startOffset: prop.value.langSpan?.startOffset ?? prop.value.span.startOffset,
      endOffset: prop.value.langSpan?.endOffset ?? prop.value.span.endOffset,
    });
  }
}

/**
 * Runs semantic OntoLex-Lemon / TEI Lex-0 checks on an `OntolexDocument`:
 * - `ONT1001`: Syntax errors
 * - `ONT2001`: Missing canonical form on an entry
 * - `ONT2002`: Duplicate lexicon, entry, or sense ID
 * - `ONT2003`: Undefined lexicon reference
 * - `ONT2004`: Undefined sense reference
 * - `ONT3001`: Invalid BCP-47 language tag
 */
export function lintOntolexModel(doc: OntolexDocument): OntolexLintDiagnostic[] {
  const diagnostics: OntolexLintDiagnostic[] = [];

  for (const err of doc.parseErrors) {
    diagnostics.push({
      code: OntolexErrorCode.PARSE_ERROR.code,
      rule: OntolexErrorCode.PARSE_ERROR.rule,
      severity: OntolexErrorCode.PARSE_ERROR.severity,
      message: OntolexErrorCode.PARSE_ERROR.message(err.message),
      startOffset: err.startOffset,
      endOffset: err.endOffset,
    });
  }

  const lexiconIds = new Set<string>();
  for (const lex of doc.lexicons) {
    if (lexiconIds.has(lex.id)) {
      diagnostics.push({
        code: OntolexErrorCode.DUPLICATE_ID.code,
        rule: OntolexErrorCode.DUPLICATE_ID.rule,
        severity: OntolexErrorCode.DUPLICATE_ID.severity,
        message: OntolexErrorCode.DUPLICATE_ID.message("lexicon", lex.id),
        startOffset: lex.idSpan.startOffset,
        endOffset: lex.idSpan.endOffset,
      });
    } else {
      lexiconIds.add(lex.id);
    }

    if (lex.language !== undefined && !isValidBcp47Tag(lex.language)) {
      diagnostics.push({
        code: OntolexErrorCode.INVALID_BCP47_TAG.code,
        rule: OntolexErrorCode.INVALID_BCP47_TAG.rule,
        severity: OntolexErrorCode.INVALID_BCP47_TAG.severity,
        message: OntolexErrorCode.INVALID_BCP47_TAG.message(lex.language),
        startOffset: lex.languageSpan?.startOffset ?? lex.span.startOffset,
        endOffset: lex.languageSpan?.endOffset ?? lex.span.endOffset,
      });
    }

    for (const prop of lex.properties) {
      checkPropertyLangTag(prop, diagnostics);
    }
  }

  const entryIds = new Set<string>();
  const senseIds = new Set<string>();

  // First pass: collect all entry IDs and sense IDs and check duplicates
  for (const entry of doc.entries) {
    if (entryIds.has(entry.id)) {
      diagnostics.push({
        code: OntolexErrorCode.DUPLICATE_ID.code,
        rule: OntolexErrorCode.DUPLICATE_ID.rule,
        severity: OntolexErrorCode.DUPLICATE_ID.severity,
        message: OntolexErrorCode.DUPLICATE_ID.message("entry", entry.id),
        startOffset: entry.idSpan.startOffset,
        endOffset: entry.idSpan.endOffset,
      });
    } else {
      entryIds.add(entry.id);
    }

    for (const sense of entry.senses) {
      if (senseIds.has(sense.id)) {
        diagnostics.push({
          code: OntolexErrorCode.DUPLICATE_ID.code,
          rule: OntolexErrorCode.DUPLICATE_ID.rule,
          severity: OntolexErrorCode.DUPLICATE_ID.severity,
          message: OntolexErrorCode.DUPLICATE_ID.message("sense", sense.id),
          startOffset: sense.idSpan.startOffset,
          endOffset: sense.idSpan.endOffset,
        });
      } else {
        senseIds.add(sense.id);
      }
    }
  }

  // Second pass: validate canonical forms, references, and language tags
  for (const entry of doc.entries) {
    if (!entry.canonical) {
      diagnostics.push({
        code: OntolexErrorCode.MISSING_CANONICAL_FORM.code,
        rule: OntolexErrorCode.MISSING_CANONICAL_FORM.rule,
        severity: OntolexErrorCode.MISSING_CANONICAL_FORM.severity,
        message: OntolexErrorCode.MISSING_CANONICAL_FORM.message(entry.id),
        startOffset: entry.idSpan.startOffset,
        endOffset: entry.idSpan.endOffset,
      });
    }

    if (entry.lexiconId !== undefined && !lexiconIds.has(entry.lexiconId)) {
      diagnostics.push({
        code: OntolexErrorCode.UNDEFINED_LEXICON_REF.code,
        rule: OntolexErrorCode.UNDEFINED_LEXICON_REF.rule,
        severity: OntolexErrorCode.UNDEFINED_LEXICON_REF.severity,
        message: OntolexErrorCode.UNDEFINED_LEXICON_REF.message(entry.lexiconId),
        startOffset: entry.lexiconSpan?.startOffset ?? entry.span.startOffset,
        endOffset: entry.lexiconSpan?.endOffset ?? entry.span.endOffset,
      });
    }

    for (const prop of entry.properties) {
      checkPropertyLangTag(prop, diagnostics);
      if (SENSE_REF_KEYS.has(prop.key) && prop.value.kind === "id" && !senseIds.has(prop.value.value)) {
        diagnostics.push({
          code: OntolexErrorCode.UNDEFINED_SENSE_REF.code,
          rule: OntolexErrorCode.UNDEFINED_SENSE_REF.rule,
          severity: OntolexErrorCode.UNDEFINED_SENSE_REF.severity,
          message: OntolexErrorCode.UNDEFINED_SENSE_REF.message(prop.value.value),
          startOffset: prop.value.span.startOffset,
          endOffset: prop.value.span.endOffset,
        });
      }
    }

    for (const form of entry.forms) {
      if (form.lang !== undefined && !isValidBcp47Tag(form.lang)) {
        diagnostics.push({
          code: OntolexErrorCode.INVALID_BCP47_TAG.code,
          rule: OntolexErrorCode.INVALID_BCP47_TAG.rule,
          severity: OntolexErrorCode.INVALID_BCP47_TAG.severity,
          message: OntolexErrorCode.INVALID_BCP47_TAG.message(form.lang),
          startOffset: form.langSpan?.startOffset ?? form.span.startOffset,
          endOffset: form.langSpan?.endOffset ?? form.span.endOffset,
        });
      }
      for (const prop of form.properties) {
        checkPropertyLangTag(prop, diagnostics);
      }
    }

    for (const sense of entry.senses) {
      for (const prop of sense.properties) {
        checkPropertyLangTag(prop, diagnostics);
        if (SENSE_REF_KEYS.has(prop.key) && prop.value.kind === "id" && !senseIds.has(prop.value.value)) {
          diagnostics.push({
            code: OntolexErrorCode.UNDEFINED_SENSE_REF.code,
            rule: OntolexErrorCode.UNDEFINED_SENSE_REF.rule,
            severity: OntolexErrorCode.UNDEFINED_SENSE_REF.severity,
            message: OntolexErrorCode.UNDEFINED_SENSE_REF.message(prop.value.value),
            startOffset: prop.value.span.startOffset,
            endOffset: prop.value.span.endOffset,
          });
        }
      }
    }
  }

  return diagnostics;
}

/**
 * Runs static semantic lints over a parsed `@modelscript/ontolex` WASM GLR CST.
 */
export function lintOntolexDocument(rootNode: GenericSyntaxNode, sourceText?: string): OntolexLintDiagnostic[] {
  const model = cstToOntolexDocument(rootNode, sourceText);
  const diagnostics = lintOntolexModel(model);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && !diagnostics.some((d) => d.code === OntolexErrorCode.PARSE_ERROR.code)) {
    diagnostics.unshift({
      code: OntolexErrorCode.PARSE_ERROR.code,
      rule: OntolexErrorCode.PARSE_ERROR.rule,
      severity: OntolexErrorCode.PARSE_ERROR.severity,
      message: "OntoLex syntax error in document.",
      ...spanOf(rootNode),
    });
  }

  return diagnostics;
}

/**
 * Convenience wrapper that parses raw OntoLex text and runs `lintOntolexModel`.
 */
export function lintOntolexSource(sourceText: string): OntolexLintDiagnostic[] {
  return lintOntolexModel(parseOntolexSource(sourceText));
}
