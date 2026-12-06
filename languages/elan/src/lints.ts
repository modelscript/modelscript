// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  collectElementsByLocalName,
  cstToElanDocument,
  getAttr,
  parseElanXml,
  spanOf,
  type ElanDocumentModel,
  type ElanElementNode,
  type GenericSyntaxNode,
} from "./ast.js";
import { ElanErrorCode } from "./errors.js";

export interface ElanLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

/**
 * Core semantic linter operating on an `ElanDocumentModel`.
 */
export function lintElanModel(doc: ElanDocumentModel): ElanLintDiagnostic[] {
  const diagnostics: ElanLintDiagnostic[] = [];

  for (const err of doc.parseErrors) {
    diagnostics.push({
      code: ElanErrorCode.PARSE_ERROR.code,
      rule: ElanErrorCode.PARSE_ERROR.rule,
      severity: ElanErrorCode.PARSE_ERROR.severity,
      message: err.message,
      startOffset: err.startOffset,
      endOffset: err.endOffset,
    });
  }

  // Pass 1: Collect TIME_SLOT_IDs, TIER_IDs, ANNOTATION_IDs and detect duplicates
  const timeSlots = new Map<string, number | undefined>();
  for (const slotEl of collectElementsByLocalName(doc.roots, "TIME_SLOT")) {
    const idAttr = getAttr(slotEl, "TIME_SLOT_ID");
    if (!idAttr) continue;
    const slotId = idAttr.value.trim();
    if (!slotId) continue;
    if (timeSlots.has(slotId)) {
      diagnostics.push({
        code: ElanErrorCode.DUPLICATE_TIME_SLOT_ID.code,
        rule: ElanErrorCode.DUPLICATE_TIME_SLOT_ID.rule,
        severity: ElanErrorCode.DUPLICATE_TIME_SLOT_ID.severity,
        message: ElanErrorCode.DUPLICATE_TIME_SLOT_ID.message(slotId),
        startOffset: idAttr.valueStartOffset,
        endOffset: idAttr.valueEndOffset,
      });
    } else {
      const valAttr = getAttr(slotEl, "TIME_VALUE");
      const rawNum = valAttr !== undefined && valAttr.value.trim() !== "" ? Number(valAttr.value.trim()) : undefined;
      timeSlots.set(slotId, rawNum !== undefined && Number.isFinite(rawNum) ? rawNum : undefined);
    }
  }

  const tierIds = new Set<string>();
  for (const tierEl of collectElementsByLocalName(doc.roots, "TIER")) {
    const tierIdAttr = getAttr(tierEl, "TIER_ID");
    const tierId = tierIdAttr?.value.trim();
    if (tierId) tierIds.add(tierId);
  }

  const annotationIds = new Set<string>();
  const collectAnnId = (el: ElanElementNode): void => {
    if (el.localName === "ALIGNABLE_ANNOTATION" || el.localName === "REF_ANNOTATION") {
      const idAttr = getAttr(el, "ANNOTATION_ID");
      const annId = idAttr?.value.trim();
      if (idAttr && annId) {
        if (annotationIds.has(annId)) {
          diagnostics.push({
            code: ElanErrorCode.DUPLICATE_ANNOTATION_ID.code,
            rule: ElanErrorCode.DUPLICATE_ANNOTATION_ID.rule,
            severity: ElanErrorCode.DUPLICATE_ANNOTATION_ID.severity,
            message: ElanErrorCode.DUPLICATE_ANNOTATION_ID.message(annId),
            startOffset: idAttr.valueStartOffset,
            endOffset: idAttr.valueEndOffset,
          });
        } else {
          annotationIds.add(annId);
        }
      }
    }
    for (const ch of el.children) {
      if (ch.kind === "element") collectAnnId(ch);
    }
  };
  for (const root of doc.roots) collectAnnId(root);

  // Pass 2: Validate mismatched tags, TIER PARENT_REF, TIME_SLOT_REF1/2, intervals, and ANNOTATION_REF
  const validateEl = (el: ElanElementNode): void => {
    if (!el.selfClosing && el.closeTagName !== undefined && el.closeTagName !== el.tagName) {
      diagnostics.push({
        code: ElanErrorCode.MISMATCHED_TAG.code,
        rule: ElanErrorCode.MISMATCHED_TAG.rule,
        severity: ElanErrorCode.MISMATCHED_TAG.severity,
        message: ElanErrorCode.MISMATCHED_TAG.message(el.tagName, el.closeTagName),
        startOffset: el.startOffset,
        endOffset: el.endOffset,
      });
    }

    if (el.localName === "TIER") {
      const parentAttr = getAttr(el, "PARENT_REF");
      const tierId = getAttr(el, "TIER_ID")?.value.trim() ?? "";
      if (parentAttr && parentAttr.value.trim().length > 0) {
        const parentRef = parentAttr.value.trim();
        if (!tierIds.has(parentRef)) {
          diagnostics.push({
            code: ElanErrorCode.MISSING_PARENT_TIER.code,
            rule: ElanErrorCode.MISSING_PARENT_TIER.rule,
            severity: ElanErrorCode.MISSING_PARENT_TIER.severity,
            message: ElanErrorCode.MISSING_PARENT_TIER.message(tierId || "<unnamed>", parentRef),
            startOffset: parentAttr.valueStartOffset,
            endOffset: parentAttr.valueEndOffset,
          });
        }
      }
    } else if (el.localName === "ALIGNABLE_ANNOTATION") {
      const annId = getAttr(el, "ANNOTATION_ID")?.value.trim() ?? "<unnamed>";
      const ref1Attr = getAttr(el, "TIME_SLOT_REF1");
      const ref2Attr = getAttr(el, "TIME_SLOT_REF2");
      const ref1 = ref1Attr?.value.trim();
      const ref2 = ref2Attr?.value.trim();

      if (ref1Attr && (!ref1 || !timeSlots.has(ref1))) {
        diagnostics.push({
          code: ElanErrorCode.UNDEFINED_TIME_SLOT.code,
          rule: ElanErrorCode.UNDEFINED_TIME_SLOT.rule,
          severity: ElanErrorCode.UNDEFINED_TIME_SLOT.severity,
          message: ElanErrorCode.UNDEFINED_TIME_SLOT.message("TIME_SLOT_REF1", ref1 ?? ""),
          startOffset: ref1Attr.valueStartOffset,
          endOffset: ref1Attr.valueEndOffset,
        });
      }
      if (ref2Attr && (!ref2 || !timeSlots.has(ref2))) {
        diagnostics.push({
          code: ElanErrorCode.UNDEFINED_TIME_SLOT.code,
          rule: ElanErrorCode.UNDEFINED_TIME_SLOT.rule,
          severity: ElanErrorCode.UNDEFINED_TIME_SLOT.severity,
          message: ElanErrorCode.UNDEFINED_TIME_SLOT.message("TIME_SLOT_REF2", ref2 ?? ""),
          startOffset: ref2Attr.valueStartOffset,
          endOffset: ref2Attr.valueEndOffset,
        });
      }

      if (ref1 && ref2 && timeSlots.has(ref1) && timeSlots.has(ref2)) {
        const t1 = timeSlots.get(ref1);
        const t2 = timeSlots.get(ref2);
        if (t1 !== undefined && t2 !== undefined && t1 > t2) {
          diagnostics.push({
            code: ElanErrorCode.INVERTED_TIME_INTERVAL.code,
            rule: ElanErrorCode.INVERTED_TIME_INTERVAL.rule,
            severity: ElanErrorCode.INVERTED_TIME_INTERVAL.severity,
            message: ElanErrorCode.INVERTED_TIME_INTERVAL.message(annId, ref1, t1, ref2, t2),
            startOffset: el.startOffset,
            endOffset: el.openTagEndOffset,
          });
        }
      }
    } else if (el.localName === "REF_ANNOTATION") {
      const annId = getAttr(el, "ANNOTATION_ID")?.value.trim() ?? "<unnamed>";
      const refAttr = getAttr(el, "ANNOTATION_REF");
      const targetRef = refAttr?.value.trim();
      if (refAttr && (!targetRef || !annotationIds.has(targetRef))) {
        diagnostics.push({
          code: ElanErrorCode.UNDEFINED_ANNOTATION_REF.code,
          rule: ElanErrorCode.UNDEFINED_ANNOTATION_REF.rule,
          severity: ElanErrorCode.UNDEFINED_ANNOTATION_REF.severity,
          message: ElanErrorCode.UNDEFINED_ANNOTATION_REF.message(annId, targetRef ?? ""),
          startOffset: refAttr.valueStartOffset,
          endOffset: refAttr.valueEndOffset,
        });
      }
    }

    for (const ch of el.children) {
      if (ch.kind === "element") validateEl(ch);
    }
  };

  for (const root of doc.roots) validateEl(root);

  return diagnostics;
}

/**
 * Runs static semantic lints over a parsed `@modelscript/elan` WASM GLR CST.
 */
export function lintElanDocument(rootNode: GenericSyntaxNode, sourceText?: string): ElanLintDiagnostic[] {
  const model = cstToElanDocument(rootNode, sourceText);
  const diagnostics = lintElanModel(model);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && !diagnostics.some((d) => d.code === ElanErrorCode.PARSE_ERROR.code)) {
    diagnostics.unshift({
      code: ElanErrorCode.PARSE_ERROR.code,
      rule: ElanErrorCode.PARSE_ERROR.rule,
      severity: ElanErrorCode.PARSE_ERROR.severity,
      message: "ELAN EAF XML syntax error in document.",
      ...spanOf(rootNode),
    });
  }

  return diagnostics;
}

/**
 * Convenience wrapper that parses raw ELAN `.eaf` XML source and runs `lintElanModel`.
 */
export function lintElanSource(source: string): ElanLintDiagnostic[] {
  return lintElanModel(parseElanXml(source));
}
