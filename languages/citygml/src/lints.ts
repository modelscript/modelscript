// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  CITYGML_VALID_LOD_SOLIDS,
  collectElementText,
  cstToCityGmlDocument,
  parseCityGmlXml,
  parsePosListCoordinates,
  type CityGmlDocumentModel,
  type CityGmlElementNode,
  type GenericSyntaxNode,
} from "./ast.js";
import { CityGmlErrorCode } from "./errors.js";

export interface CityGmlLintDiagnostic {
  readonly code: number;
  readonly id: string;
  readonly rule: string;
  readonly severity: "error" | "warning" | "info";
  readonly message: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

const VALID_LOD_SOLID_SET = new Set<string>(CITYGML_VALID_LOD_SOLIDS);
const RING_CLOSURE_EPS = 1e-9;

function childElements(el: CityGmlElementNode): CityGmlElementNode[] {
  return el.children.filter((c): c is CityGmlElementNode => c.kind === "element");
}

function isValidLodTag(localName: string): boolean {
  if (/^lod.*Solid$/i.test(localName)) {
    return VALID_LOD_SOLID_SET.has(localName);
  }
  if (/^lod/i.test(localName)) {
    return /^lod(?:0(?:FootPrint|RoofEdge|MultiCurve|MultiSurface|MultiPoint)|[1-4](?:MultiSurface|MultiCurve|MultiPoint|Geometry|TerrainIntersection))$/i.test(
      localName,
    );
  }
  return true;
}

function formatVertex(x: number, y: number, z: number): string {
  return `${x}, ${y}, ${z}`;
}

/**
 * Core semantic & geometric linter operating on a `CityGmlDocumentModel`.
 */
export function lintCityGmlModel(doc: CityGmlDocumentModel): CityGmlLintDiagnostic[] {
  const diagnostics: CityGmlLintDiagnostic[] = [];

  for (const err of doc.parseErrors) {
    diagnostics.push({
      code: CityGmlErrorCode.PARSE_ERROR.code,
      id: CityGmlErrorCode.PARSE_ERROR.id,
      rule: CityGmlErrorCode.PARSE_ERROR.rule,
      severity: CityGmlErrorCode.PARSE_ERROR.severity,
      message: err.message,
      startOffset: err.startOffset,
      endOffset: err.endOffset,
    });
  }

  for (const mis of doc.mismatchedTags) {
    diagnostics.push({
      code: CityGmlErrorCode.MISMATCHED_TAG.code,
      id: CityGmlErrorCode.MISMATCHED_TAG.id,
      rule: CityGmlErrorCode.MISMATCHED_TAG.rule,
      severity: CityGmlErrorCode.MISMATCHED_TAG.severity,
      message: CityGmlErrorCode.MISMATCHED_TAG.message(mis.openName || "?", mis.closeName),
      startOffset: mis.startOffset,
      endOffset: mis.endOffset,
    });
  }

  const visitElement = (el: CityGmlElementNode): void => {
    if (!el.selfClosing && el.closeTagName !== undefined && el.closeTagName !== el.tagName) {
      diagnostics.push({
        code: CityGmlErrorCode.MISMATCHED_TAG.code,
        id: CityGmlErrorCode.MISMATCHED_TAG.id,
        rule: CityGmlErrorCode.MISMATCHED_TAG.rule,
        severity: CityGmlErrorCode.MISMATCHED_TAG.severity,
        message: CityGmlErrorCode.MISMATCHED_TAG.message(el.tagName, el.closeTagName),
        startOffset: el.startOffset,
        endOffset: el.endOffset,
      });
    }

    if (/^lod/i.test(el.localName) && !isValidLodTag(el.localName)) {
      diagnostics.push({
        code: CityGmlErrorCode.INVALID_LOD_TAG.code,
        id: CityGmlErrorCode.INVALID_LOD_TAG.id,
        rule: CityGmlErrorCode.INVALID_LOD_TAG.rule,
        severity: CityGmlErrorCode.INVALID_LOD_TAG.severity,
        message: CityGmlErrorCode.INVALID_LOD_TAG.message(el.localName),
        startOffset: el.startOffset,
        endOffset: el.openTagEndOffset,
      });
    }

    if (el.localName === "measuredHeight") {
      const raw = collectElementText(el);
      const val = raw === "" ? Number.NaN : Number(raw);
      if (!Number.isFinite(val) || val < 0) {
        diagnostics.push({
          code: CityGmlErrorCode.NEGATIVE_MEASURED_HEIGHT.code,
          id: CityGmlErrorCode.NEGATIVE_MEASURED_HEIGHT.id,
          rule: CityGmlErrorCode.NEGATIVE_MEASURED_HEIGHT.rule,
          severity: CityGmlErrorCode.NEGATIVE_MEASURED_HEIGHT.severity,
          message: CityGmlErrorCode.NEGATIVE_MEASURED_HEIGHT.message(raw),
          startOffset: el.startOffset,
          endOffset: el.endOffset,
        });
      }
    }

    if (el.localName === "posList") {
      const { values, invalidTokens } = parsePosListCoordinates(collectElementText(el));
      if (invalidTokens.length > 0 || values.length % 3 !== 0 || values.length < 12) {
        diagnostics.push({
          code: CityGmlErrorCode.INVALID_POSLIST_3D.code,
          id: CityGmlErrorCode.INVALID_POSLIST_3D.id,
          rule: CityGmlErrorCode.INVALID_POSLIST_3D.rule,
          severity: CityGmlErrorCode.INVALID_POSLIST_3D.severity,
          message: CityGmlErrorCode.INVALID_POSLIST_3D.message(values.length),
          startOffset: el.startOffset,
          endOffset: el.endOffset,
        });
      }
    }

    if (el.localName === "LinearRing") {
      const kids = childElements(el);
      const posListEl = kids.find((k) => k.localName === "posList");
      let ringValues: readonly number[] | undefined;

      if (posListEl) {
        const parsed = parsePosListCoordinates(collectElementText(posListEl));
        if (parsed.invalidTokens.length === 0) {
          ringValues = parsed.values;
        }
      } else {
        const posNodes = kids.filter((k) => k.localName === "pos");
        if (posNodes.length > 0) {
          const combined: number[] = [];
          let valid = true;
          for (const pn of posNodes) {
            const parsed = parsePosListCoordinates(collectElementText(pn));
            if (parsed.invalidTokens.length > 0 || parsed.values.length !== 3) {
              valid = false;
              break;
            }
            combined.push(...parsed.values);
          }
          if (valid) {
            ringValues = combined;
          }
        }
      }

      if (ringValues && ringValues.length >= 6 && ringValues.length % 3 === 0) {
        const x0 = ringValues[0] ?? 0;
        const y0 = ringValues[1] ?? 0;
        const z0 = ringValues[2] ?? 0;
        const xn = ringValues[ringValues.length - 3] ?? 0;
        const yn = ringValues[ringValues.length - 2] ?? 0;
        const zn = ringValues[ringValues.length - 1] ?? 0;
        if (
          Math.abs(x0 - xn) > RING_CLOSURE_EPS ||
          Math.abs(y0 - yn) > RING_CLOSURE_EPS ||
          Math.abs(z0 - zn) > RING_CLOSURE_EPS
        ) {
          diagnostics.push({
            code: CityGmlErrorCode.UNCLOSED_LINEAR_RING.code,
            id: CityGmlErrorCode.UNCLOSED_LINEAR_RING.id,
            rule: CityGmlErrorCode.UNCLOSED_LINEAR_RING.rule,
            severity: CityGmlErrorCode.UNCLOSED_LINEAR_RING.severity,
            message: CityGmlErrorCode.UNCLOSED_LINEAR_RING.message(formatVertex(x0, y0, z0), formatVertex(xn, yn, zn)),
            startOffset: el.startOffset,
            endOffset: el.openTagEndOffset,
          });
        }
      }
    }

    for (const child of childElements(el)) {
      visitElement(child);
    }
  };

  for (const root of doc.roots) {
    visitElement(root);
  }

  return diagnostics;
}

/**
 * Lints a parsed `@modelscript/citygml` WASM GLR CST root node.
 */
export function lintCityGmlDocument(rootNode: GenericSyntaxNode, sourceText?: string): CityGmlLintDiagnostic[] {
  const cstDoc = cstToCityGmlDocument(rootNode, sourceText);
  if (sourceText !== undefined) {
    const tsDoc = parseCityGmlXml(sourceText);
    if (cstDoc.parseErrors.length === 0 && tsDoc.mismatchedTags.length > 0) {
      return lintCityGmlModel({
        roots: cstDoc.roots,
        parseErrors: cstDoc.parseErrors,
        mismatchedTags: tsDoc.mismatchedTags,
      });
    }
  }
  return lintCityGmlModel(cstDoc);
}

/**
 * Parses and lints raw CityGML XML source text.
 */
export function lintCityGmlSource(sourceText: string): CityGmlLintDiagnostic[] {
  return lintCityGmlModel(parseCityGmlXml(sourceText));
}
