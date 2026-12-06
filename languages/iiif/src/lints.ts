// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getChildren,
  getSpan,
  getText,
  jsValueToSpanned,
  lowerIiifJsonCst,
  parseMediaFragmentUri,
  parseXywhSpec,
  type GenericSyntaxNode,
  type JsonSpannedValue,
  type ParsedXywhBox,
  type SourceSpan,
} from "./ast.js";
import { IiifErrorCode } from "./errors.js";

export interface IiifLintDiagnostic {
  readonly code: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

const IIIF_PRESENTATION_3_CONTEXT = "http://iiif.io/api/presentation/3/context.json";

interface CanvasMeta {
  readonly id: string;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
  readonly span: SourceSpan;
}

function collectParseErrors(
  rootNode: GenericSyntaxNode,
  sourceText: string | undefined,
  diagnostics: IiifLintDiagnostic[],
): void {
  const walk = (n: GenericSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const span = getSpan(n);
      diagnostics.push({
        code: IiifErrorCode.PARSE_ERROR.code,
        rule: IiifErrorCode.PARSE_ERROR.rule,
        severity: IiifErrorCode.PARSE_ERROR.severity,
        message: IiifErrorCode.PARSE_ERROR.message(getText(n, sourceText).slice(0, 32)),
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      });
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  const rootHasErr = typeof rootNode.hasError === "function" ? rootNode.hasError() : Boolean(rootNode.hasError);
  if (rootHasErr && !diagnostics.some((d) => d.code === IiifErrorCode.PARSE_ERROR.code)) {
    const span = getSpan(rootNode);
    diagnostics.push({
      code: IiifErrorCode.PARSE_ERROR.code,
      rule: IiifErrorCode.PARSE_ERROR.rule,
      severity: IiifErrorCode.PARSE_ERROR.severity,
      message: "IIIF JSON syntax error in document.",
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
  }
}

function getStringField(
  obj: Extract<JsonSpannedValue, { kind: "object" }>,
  key: string,
): { value: string; span: SourceSpan } | undefined {
  const entry = obj.entries.get(key);
  if (!entry || entry.value.kind !== "string") return undefined;
  return { value: entry.value.value, span: entry.value.span };
}

function getNumberField(obj: Extract<JsonSpannedValue, { kind: "object" }>, key: string): number | undefined {
  const entry = obj.entries.get(key);
  if (!entry || entry.value.kind !== "number") return undefined;
  return entry.value.value;
}

function checkRequiredIdAndType(
  obj: Extract<JsonSpannedValue, { kind: "object" }>,
  resourceKind: string,
  diagnostics: IiifLintDiagnostic[],
): { id?: string | undefined; type?: string | undefined } {
  const idField = getStringField(obj, "id");
  if (!idField || idField.value.trim().length === 0) {
    const entry = obj.entries.get("id");
    const span = entry ? entry.pairSpan : obj.span;
    diagnostics.push({
      code: IiifErrorCode.MISSING_ID.code,
      rule: IiifErrorCode.MISSING_ID.rule,
      severity: IiifErrorCode.MISSING_ID.severity,
      message: IiifErrorCode.MISSING_ID.message(resourceKind),
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
  }

  const typeField = getStringField(obj, "type");
  if (!typeField || typeField.value.trim().length === 0) {
    const entry = obj.entries.get("type");
    const span = entry ? entry.pairSpan : obj.span;
    diagnostics.push({
      code: IiifErrorCode.MISSING_TYPE.code,
      rule: IiifErrorCode.MISSING_TYPE.rule,
      severity: IiifErrorCode.MISSING_TYPE.severity,
      message: IiifErrorCode.MISSING_TYPE.message(resourceKind),
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
  }

  return { id: idField?.value, type: typeField?.value };
}

function hasValidIiif3Context(ctxVal: JsonSpannedValue): boolean {
  if (ctxVal.kind === "string") {
    return ctxVal.value === IIIF_PRESENTATION_3_CONTEXT;
  }
  if (ctxVal.kind === "array") {
    return ctxVal.items.some((it) => it.kind === "string" && it.value === IIIF_PRESENTATION_3_CONTEXT);
  }
  return false;
}

interface ExtractedTarget {
  readonly baseId?: string | undefined;
  readonly box?: ParsedXywhBox | undefined;
  readonly xywhError?: string | undefined;
  readonly span: SourceSpan;
}

function extractTargetsFromValue(targetVal: JsonSpannedValue): ExtractedTarget[] {
  if (targetVal.kind === "string") {
    const parsed = parseMediaFragmentUri(targetVal.value);
    return [
      {
        baseId: parsed.baseId,
        box: parsed.xywh,
        xywhError: parsed.xywhError,
        span: targetVal.span,
      },
    ];
  }
  if (targetVal.kind === "array") {
    const out: ExtractedTarget[] = [];
    for (const item of targetVal.items) {
      out.push(...extractTargetsFromValue(item));
    }
    return out;
  }
  if (targetVal.kind === "object") {
    const typeField = getStringField(targetVal, "type");
    if (typeField?.value === "SpecificResource") {
      const sourceEntry = targetVal.entries.get("source");
      let baseId: string | undefined;
      let targetSpan = targetVal.span;
      if (sourceEntry?.value.kind === "string") {
        baseId = parseMediaFragmentUri(sourceEntry.value.value).baseId;
        targetSpan = sourceEntry.value.span;
      } else if (sourceEntry?.value.kind === "object") {
        const srcId = getStringField(sourceEntry.value, "id");
        if (srcId) {
          baseId = parseMediaFragmentUri(srcId.value).baseId;
          targetSpan = srcId.span;
        }
      }

      const selectorEntry = targetVal.entries.get("selector");
      let box: ParsedXywhBox | undefined;
      let xywhError: string | undefined;
      let selectorSpan = targetVal.span;
      if (selectorEntry?.value.kind === "object") {
        const selType = getStringField(selectorEntry.value, "type");
        const selVal = getStringField(selectorEntry.value, "value");
        if (selType?.value === "FragmentSelector" && selVal) {
          selectorSpan = selVal.span;
          const res = parseXywhSpec(selVal.value);
          box = res.box;
          xywhError = res.error;
        }
      }

      return [
        {
          baseId,
          box,
          xywhError,
          span: xywhError ? selectorSpan : targetSpan,
        },
      ];
    }

    const idField = getStringField(targetVal, "id");
    if (idField) {
      const parsed = parseMediaFragmentUri(idField.value);
      return [
        {
          baseId: parsed.baseId,
          box: parsed.xywh,
          xywhError: parsed.xywhError,
          span: idField.span,
        },
      ];
    }
  }
  return [];
}

/**
 * Validates a lowered `JsonSpannedValue` against IIIF Presentation API 3.0 rules:
 * - `IIIF2001`: Missing or invalid `@context`
 * - `IIIF2002`: Missing required `id`
 * - `IIIF2003`: Missing required `type`
 * - `IIIF2004`: Missing required `items`
 * - `IIIF3001`: Invalid `xywh=x,y,w,h` media-fragment bounds or out-of-canvas dimensions
 * - `IIIF3002`: Broken canvas target reference
 */
export function lintIiifAst(root: JsonSpannedValue | null): IiifLintDiagnostic[] {
  const diagnostics: IiifLintDiagnostic[] = [];
  if (!root || root.kind !== "object") {
    return diagnostics;
  }

  // 1. Validate root @context
  const ctxEntry = root.entries.get("@context");
  if (!ctxEntry) {
    diagnostics.push({
      code: IiifErrorCode.MISSING_CONTEXT.code,
      rule: IiifErrorCode.MISSING_CONTEXT.rule,
      severity: IiifErrorCode.MISSING_CONTEXT.severity,
      message: IiifErrorCode.MISSING_CONTEXT.message(`missing required '@context' ('${IIIF_PRESENTATION_3_CONTEXT}').`),
      startOffset: root.span.startOffset,
      endOffset: root.span.endOffset,
    });
  } else if (!hasValidIiif3Context(ctxEntry.value)) {
    diagnostics.push({
      code: IiifErrorCode.MISSING_CONTEXT.code,
      rule: IiifErrorCode.MISSING_CONTEXT.rule,
      severity: IiifErrorCode.MISSING_CONTEXT.severity,
      message: IiifErrorCode.MISSING_CONTEXT.message(`expected '${IIIF_PRESENTATION_3_CONTEXT}'.`),
      startOffset: ctxEntry.value.span.startOffset,
      endOffset: ctxEntry.value.span.endOffset,
    });
  }

  // 2. Validate root id, type, items
  const rootMeta = checkRequiredIdAndType(root, "Manifest", diagnostics);
  const rootType = rootMeta.type;

  const itemsEntry = root.entries.get("items");
  if (!itemsEntry || itemsEntry.value.kind !== "array") {
    const span = itemsEntry ? itemsEntry.pairSpan : root.span;
    diagnostics.push({
      code: IiifErrorCode.MISSING_ITEMS.code,
      rule: IiifErrorCode.MISSING_ITEMS.rule,
      severity: IiifErrorCode.MISSING_ITEMS.severity,
      message: IiifErrorCode.MISSING_ITEMS.message(rootType ?? "Manifest"),
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
    return diagnostics;
  }

  // 3. Index Canvases in root.items (or skip canvas target enforcement if root is Collection)
  const canvasMap = new Map<string, CanvasMeta>();
  const annotationPages: Array<{
    page: Extract<JsonSpannedValue, { kind: "object" }>;
    parentCanvasId?: string | undefined;
  }> = [];

  for (const item of itemsEntry.value.items) {
    if (item.kind !== "object") continue;
    const itemMeta = checkRequiredIdAndType(item, "Canvas", diagnostics);
    if (itemMeta.type === "Canvas" || rootType === "Manifest" || rootType === undefined) {
      if (itemMeta.id) {
        canvasMap.set(itemMeta.id, {
          id: itemMeta.id,
          width: getNumberField(item, "width"),
          height: getNumberField(item, "height"),
          span: item.span,
        });
      }

      const canvasItems = item.entries.get("items");
      if (!canvasItems || canvasItems.value.kind !== "array") {
        const span = canvasItems ? canvasItems.pairSpan : item.span;
        diagnostics.push({
          code: IiifErrorCode.MISSING_ITEMS.code,
          rule: IiifErrorCode.MISSING_ITEMS.rule,
          severity: IiifErrorCode.MISSING_ITEMS.severity,
          message: IiifErrorCode.MISSING_ITEMS.message("Canvas"),
          startOffset: span.startOffset,
          endOffset: span.endOffset,
        });
      } else {
        for (const page of canvasItems.value.items) {
          if (page.kind === "object") {
            annotationPages.push({ page, parentCanvasId: itemMeta.id });
          }
        }
      }

      const canvasAnns = item.entries.get("annotations");
      if (canvasAnns?.value.kind === "array") {
        for (const page of canvasAnns.value.items) {
          if (page.kind === "object") {
            annotationPages.push({ page, parentCanvasId: itemMeta.id });
          }
        }
      }
    }
  }

  const rootAnns = root.entries.get("annotations");
  if (rootAnns?.value.kind === "array") {
    for (const page of rootAnns.value.items) {
      if (page.kind === "object") {
        annotationPages.push({ page });
      }
    }
  }

  // 4. Validate AnnotationPages, Annotations, target canvas references, and xywh bounds
  for (const { page } of annotationPages) {
    checkRequiredIdAndType(page, "AnnotationPage", diagnostics);
    const pageItems = page.entries.get("items");
    if (!pageItems || pageItems.value.kind !== "array") {
      const span = pageItems ? pageItems.pairSpan : page.span;
      diagnostics.push({
        code: IiifErrorCode.MISSING_ITEMS.code,
        rule: IiifErrorCode.MISSING_ITEMS.rule,
        severity: IiifErrorCode.MISSING_ITEMS.severity,
        message: IiifErrorCode.MISSING_ITEMS.message("AnnotationPage"),
        startOffset: span.startOffset,
        endOffset: span.endOffset,
      });
      continue;
    }

    for (const ann of pageItems.value.items) {
      if (ann.kind !== "object") continue;
      checkRequiredIdAndType(ann, "Annotation", diagnostics);

      const targetEntry = ann.entries.get("target");
      if (!targetEntry) continue;

      const targets = extractTargetsFromValue(targetEntry.value);
      for (const tgt of targets) {
        if (tgt.xywhError) {
          diagnostics.push({
            code: IiifErrorCode.INVALID_MEDIA_FRAGMENT.code,
            rule: IiifErrorCode.INVALID_MEDIA_FRAGMENT.rule,
            severity: IiifErrorCode.INVALID_MEDIA_FRAGMENT.severity,
            message: IiifErrorCode.INVALID_MEDIA_FRAGMENT.message(tgt.xywhError),
            startOffset: tgt.span.startOffset,
            endOffset: tgt.span.endOffset,
          });
        }

        if (tgt.baseId !== undefined) {
          const canvas = canvasMap.get(tgt.baseId);
          if (!canvas) {
            diagnostics.push({
              code: IiifErrorCode.BROKEN_CANVAS_TARGET.code,
              rule: IiifErrorCode.BROKEN_CANVAS_TARGET.rule,
              severity: IiifErrorCode.BROKEN_CANVAS_TARGET.severity,
              message: IiifErrorCode.BROKEN_CANVAS_TARGET.message(tgt.baseId),
              startOffset: tgt.span.startOffset,
              endOffset: tgt.span.endOffset,
            });
          } else if (tgt.box && tgt.box.unit === "pixel") {
            const { x, y, w, h, raw } = tgt.box;
            if (canvas.width !== undefined && x + w > canvas.width) {
              diagnostics.push({
                code: IiifErrorCode.INVALID_MEDIA_FRAGMENT.code,
                rule: IiifErrorCode.INVALID_MEDIA_FRAGMENT.rule,
                severity: IiifErrorCode.INVALID_MEDIA_FRAGMENT.severity,
                message: IiifErrorCode.INVALID_MEDIA_FRAGMENT.message(
                  `'${raw}' horizontal bound x+w (${x + w}) exceeds Canvas '${canvas.id}' width (${canvas.width}).`,
                ),
                startOffset: tgt.span.startOffset,
                endOffset: tgt.span.endOffset,
              });
            }
            if (canvas.height !== undefined && y + h > canvas.height) {
              diagnostics.push({
                code: IiifErrorCode.INVALID_MEDIA_FRAGMENT.code,
                rule: IiifErrorCode.INVALID_MEDIA_FRAGMENT.rule,
                severity: IiifErrorCode.INVALID_MEDIA_FRAGMENT.severity,
                message: IiifErrorCode.INVALID_MEDIA_FRAGMENT.message(
                  `'${raw}' vertical bound y+h (${y + h}) exceeds Canvas '${canvas.id}' height (${canvas.height}).`,
                ),
                startOffset: tgt.span.startOffset,
                endOffset: tgt.span.endOffset,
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
 * Runs static semantic lints over a parsed `@modelscript/iiif` WASM GLR CST.
 */
export function lintIiifDocument(rootNode: GenericSyntaxNode, sourceText?: string): IiifLintDiagnostic[] {
  const diagnostics: IiifLintDiagnostic[] = [];
  collectParseErrors(rootNode, sourceText, diagnostics);
  const spanned = lowerIiifJsonCst(rootNode, sourceText);
  if (spanned) {
    diagnostics.push(...lintIiifAst(spanned));
  }
  return diagnostics;
}

/**
 * Parses and lints a raw IIIF Presentation 3.0 JSON string synchronously.
 */
export function lintIiifSource(sourceText: string): IiifLintDiagnostic[] {
  try {
    const parsed: unknown = JSON.parse(sourceText);
    return lintIiifAst(jsValueToSpanned(parsed));
  } catch (err) {
    return [
      {
        code: IiifErrorCode.PARSE_ERROR.code,
        rule: IiifErrorCode.PARSE_ERROR.rule,
        severity: IiifErrorCode.PARSE_ERROR.severity,
        message: IiifErrorCode.PARSE_ERROR.message(err instanceof Error ? err.message : String(err)),
        startOffset: 0,
        endOffset: sourceText.length,
      },
    ];
  }
}
