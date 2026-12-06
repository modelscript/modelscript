// SPDX-License-Identifier: AGPL-3.0-or-later

import { CtsErrorCode } from "./errors.js";
import { KNOWN_CEX_BLOCKS, parseCex, type CexDocument } from "./parser.js";

export interface CtsLintDiagnostic {
  readonly code: number;
  readonly id: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface ParsedCtsUrn {
  readonly namespace: string;
  readonly work: string;
  readonly passage: string;
}

export interface CtsUrnValidationResult {
  readonly valid: boolean;
  readonly reason?: string | undefined;
  readonly parsed?: ParsedCtsUrn | undefined;
}

/**
 * Validates a Canonical Text Services (CTS) URN:
 * `urn:cts:<ctsNamespace>:<work-hierarchy>:<passage>`
 */
export function validateCtsUrn(
  rawUrn: string,
  options: { requirePassage?: boolean | undefined } = {},
): CtsUrnValidationResult {
  const urn = rawUrn.trim();
  const requirePassage = options.requirePassage ?? true;

  if (!urn.startsWith("urn:cts:")) {
    return { valid: false, reason: "must start with 'urn:cts:'" };
  }
  if (/\s/.test(urn)) {
    return { valid: false, reason: "URN must not contain whitespace" };
  }

  const parts = urn.split(":");
  if (parts.length !== 5) {
    return {
      valid: false,
      reason: `expected 5 colon-separated components ('urn:cts:namespace:work:passage'), got ${parts.length}`,
    };
  }

  const ns = parts[2] ?? "";
  const work = parts[3] ?? "";
  const passage = parts[4] ?? "";

  if (!/^[A-Za-z0-9_-]+$/.test(ns)) {
    return { valid: false, reason: `invalid CTS namespace '${ns}'` };
  }

  const workParts = work.split(".");
  if (work.length === 0 || workParts.some((seg) => !/^[A-Za-z0-9_-]+$/.test(seg))) {
    return { valid: false, reason: `invalid work hierarchy '${work}'` };
  }

  if (requirePassage && passage.length === 0) {
    return { valid: false, reason: "missing passage reference after final ':'" };
  }

  if (passage.length > 0 && !/^[A-Za-z0-9_.:@[\]-]+$/.test(passage)) {
    return { valid: false, reason: `invalid passage reference '${passage}'` };
  }

  return {
    valid: true,
    parsed: { namespace: ns, work, passage },
  };
}

/**
 * Lints a parsed `CexDocument` for unknown block headers, malformed `urn:cts:` URNs,
 * duplicate passage URNs in `#!ctsdata`, and empty text passages.
 */
export function lintCtsModel(doc: CexDocument): CtsLintDiagnostic[] {
  const diagnostics: CtsLintDiagnostic[] = doc.diagnostics.map((d) => ({
    code: d.code,
    id: d.id,
    rule: d.rule,
    severity: d.severity,
    message: d.message,
    startOffset: d.startOffset,
    endOffset: d.endOffset,
  }));

  const seenPassageUrns = new Set<string>();

  for (const block of doc.blocks) {
    if (!KNOWN_CEX_BLOCKS.has(block.name.toLowerCase())) {
      diagnostics.push({
        code: CtsErrorCode.UNKNOWN_BLOCK_HEADER.code,
        id: CtsErrorCode.UNKNOWN_BLOCK_HEADER.id,
        rule: CtsErrorCode.UNKNOWN_BLOCK_HEADER.rule,
        severity: CtsErrorCode.UNKNOWN_BLOCK_HEADER.severity,
        message: CtsErrorCode.UNKNOWN_BLOCK_HEADER.message(block.name),
        startOffset: block.startOffset,
        endOffset: block.endOffset,
      });
    }

    const blockKind = block.name.toLowerCase();

    if (blockKind === "ctsdata") {
      for (const rec of block.records) {
        if (rec.fields.length < 2) {
          diagnostics.push({
            code: CtsErrorCode.SYNTAX_ERROR.code,
            id: CtsErrorCode.SYNTAX_ERROR.id,
            rule: CtsErrorCode.SYNTAX_ERROR.rule,
            severity: CtsErrorCode.SYNTAX_ERROR.severity,
            message: CtsErrorCode.SYNTAX_ERROR.message(
              `expected '#' delimiter between CTS URN and passage text in '${rec.rawText}'`,
            ),
            startOffset: rec.startOffset,
            endOffset: rec.endOffset,
          });
          continue;
        }

        const urnField = rec.fieldSpans[0]!;
        const urn = urnField.value.trim();
        const urnCheck = validateCtsUrn(urn, { requirePassage: true });
        if (!urnCheck.valid) {
          diagnostics.push({
            code: CtsErrorCode.MALFORMED_CTS_URN.code,
            id: CtsErrorCode.MALFORMED_CTS_URN.id,
            rule: CtsErrorCode.MALFORMED_CTS_URN.rule,
            severity: CtsErrorCode.MALFORMED_CTS_URN.severity,
            message: CtsErrorCode.MALFORMED_CTS_URN.message(urn, urnCheck.reason ?? "invalid CTS URN"),
            startOffset: urnField.startOffset,
            endOffset: urnField.endOffset,
          });
        } else if (seenPassageUrns.has(urn)) {
          diagnostics.push({
            code: CtsErrorCode.DUPLICATE_PASSAGE_URN.code,
            id: CtsErrorCode.DUPLICATE_PASSAGE_URN.id,
            rule: CtsErrorCode.DUPLICATE_PASSAGE_URN.rule,
            severity: CtsErrorCode.DUPLICATE_PASSAGE_URN.severity,
            message: CtsErrorCode.DUPLICATE_PASSAGE_URN.message(urn),
            startOffset: urnField.startOffset,
            endOffset: urnField.endOffset,
          });
        } else {
          seenPassageUrns.add(urn);
        }

        const passageText = rec.fields.slice(1).join("#").trim();
        if (passageText.length === 0) {
          const textSpan = rec.fieldSpans[1]!;
          diagnostics.push({
            code: CtsErrorCode.EMPTY_TEXT_PASSAGE.code,
            id: CtsErrorCode.EMPTY_TEXT_PASSAGE.id,
            rule: CtsErrorCode.EMPTY_TEXT_PASSAGE.rule,
            severity: CtsErrorCode.EMPTY_TEXT_PASSAGE.severity,
            message: CtsErrorCode.EMPTY_TEXT_PASSAGE.message(urn),
            startOffset: textSpan.startOffset,
            endOffset: Math.max(textSpan.endOffset, rec.endOffset),
          });
        }
      }
      continue;
    }

    if (blockKind === "ctscatalog") {
      for (let idx = 0; idx < block.records.length; idx++) {
        const rec = block.records[idx]!;
        const first = rec.fieldSpans[0]!;
        const val = first.value.trim();
        if (idx === 0 && val.toLowerCase() === "urn") continue;
        const urnCheck = validateCtsUrn(val, { requirePassage: false });
        if (!urnCheck.valid) {
          diagnostics.push({
            code: CtsErrorCode.MALFORMED_CTS_URN.code,
            id: CtsErrorCode.MALFORMED_CTS_URN.id,
            rule: CtsErrorCode.MALFORMED_CTS_URN.rule,
            severity: CtsErrorCode.MALFORMED_CTS_URN.severity,
            message: CtsErrorCode.MALFORMED_CTS_URN.message(val, urnCheck.reason ?? "invalid CTS URN"),
            startOffset: first.startOffset,
            endOffset: first.endOffset,
          });
        }
      }
      continue;
    }

    if (blockKind === "citerelationset" || blockKind === "relations" || blockKind === "citedata") {
      for (const rec of block.records) {
        for (const span of rec.fieldSpans) {
          const val = span.value.trim();
          if (val.startsWith("urn:cts:")) {
            const urnCheck = validateCtsUrn(val, { requirePassage: false });
            if (!urnCheck.valid) {
              diagnostics.push({
                code: CtsErrorCode.MALFORMED_CTS_URN.code,
                id: CtsErrorCode.MALFORMED_CTS_URN.id,
                rule: CtsErrorCode.MALFORMED_CTS_URN.rule,
                severity: CtsErrorCode.MALFORMED_CTS_URN.severity,
                message: CtsErrorCode.MALFORMED_CTS_URN.message(val, urnCheck.reason ?? "invalid CTS URN"),
                startOffset: span.startOffset,
                endOffset: span.endOffset,
              });
            }
          }
        }
      }
    }
  }

  return diagnostics;
}

/**
 * Parses and lints a `.cex` source string.
 */
export function lintCts(source: string): CtsLintDiagnostic[] {
  return lintCtsModel(parseCex(source));
}
