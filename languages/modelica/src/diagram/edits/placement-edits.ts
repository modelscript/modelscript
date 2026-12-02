// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EdgeUpdate as EdgeItem, PlacementItem } from "@modelscript/diagram/protocol";
import { CstUnparser } from "@modelscript/dsl";
import { Range, TextEdit } from "vscode-languageserver-types";
import { Cst } from "../../../src-gen/bindings.js";
import { containsWholeWordOutsideStrings } from "../../flattener/expressions/index.js";
import {
  findBalancedClose,
  findKeywordCallOpenParen,
  maskModelicaCommentsAndStrings,
  offsetToPosition,
  scanModelicaClassLayout,
  type ScannedComponentDecl,
} from "../scanner.js";
import type { IPlacement, ModelicaClassInstance } from "../types.js";
import { computeEdgePointEdits } from "./connect-and-edge-edits.js";
import {
  asSyntaxNode,
  asUnparserNode,
  findDescendantModification,
  getAnnotationClauseNode,
  getAstNodeFromInstance,
  getNodeRange,
} from "./cst-helpers.js";
import {
  deduplicateAndSort,
  findStatementSemicolon,
  getTextInRange,
  modelicaIdentMatches,
} from "./identifiers-and-text.js";

export function computePlacementEdits(
  docText: string,
  classInstance: ModelicaClassInstance,
  items: PlacementItem[],
): TextEdit[] {
  const lines = docText.split("\n");
  const edits: TextEdit[] = [];
  const allEdges: EdgeItem[] = [];

  for (const item of items) {
    if (item.connectedOnly) {
      // Only add placement for connected components that don't already have one
      const edit = getPlacementEditIfMissing(lines, classInstance, item);
      if (edit) edits.push(edit);
    } else {
      const edit = getPlacementEdit(lines, classInstance, item);
      if (edit) edits.push(edit);
      if (item.edges) allEdges.push(...item.edges);
    }
  }

  if (allEdges.length > 0) {
    const edgeEdits = computeEdgePointEdits(lines, classInstance, allEdges);
    edits.push(...edgeEdits);
  }

  return deduplicateAndSort(edits);
}

function patchExistingPlacementCall(
  existingPlacementText: string,
  transformKey: "transformation" | "iconTransformation",
  newTransformCall: string,
): string {
  const masked = maskModelicaCommentsAndStrings(existingPlacementText);
  const plCall = findKeywordCallOpenParen(masked, "Placement");
  if (!plCall) return `Placement(${newTransformCall})`;
  const plClose = findBalancedClose(masked, plCall.openParenIndex, existingPlacementText.length);
  if (plClose === -1) return `Placement(${newTransformCall})`;

  const innerStart = plCall.openParenIndex + 1;
  const innerMasked = masked.slice(innerStart, plClose);
  const trCall = findKeywordCallOpenParen(innerMasked, transformKey);
  if (trCall) {
    const trStartOff = innerStart + trCall.startIndex;
    const trOpenParen = innerStart + trCall.openParenIndex;
    const trCloseParen = findBalancedClose(masked, trOpenParen, plClose);
    if (trCloseParen !== -1) {
      return (
        existingPlacementText.slice(0, trStartOff) + newTransformCall + existingPlacementText.slice(trCloseParen + 1)
      );
    }
  }

  const sep = innerMasked.trim().length > 0 ? ", " : "";
  return (
    existingPlacementText.slice(0, innerStart) + `${newTransformCall}${sep}` + existingPlacementText.slice(innerStart)
  );
}

function applyScannedPlacementEdit(
  docText: string,
  lineStarts: number[],
  maskedText: string,
  scannedComp: ScannedComponentDecl,
  newPlacement: string,
  transformKey: "transformation" | "iconTransformation" = "transformation",
  newTransformCall?: string,
): TextEdit {
  if (scannedComp.annotationOpenParenOffset !== null && scannedComp.annotationCloseParenOffset !== null) {
    const annInnerStart = scannedComp.annotationOpenParenOffset + 1;
    const annClose = scannedComp.annotationCloseParenOffset;
    const maskedInner = maskedText.slice(annInnerStart, annClose);
    const plCall = findKeywordCallOpenParen(maskedInner, "Placement");
    if (plCall) {
      const plStartOff = annInnerStart + plCall.startIndex;
      const plOpenParen = annInnerStart + plCall.openParenIndex;
      const plCloseParen = findBalancedClose(maskedText, plOpenParen, annClose);
      if (plCloseParen !== -1) {
        const existingPlText = docText.slice(plStartOff, plCloseParen + 1);
        const patchedText = newTransformCall
          ? patchExistingPlacementCall(existingPlText, transformKey, newTransformCall)
          : newPlacement;
        return TextEdit.replace(
          Range.create(offsetToPosition(lineStarts, plStartOff), offsetToPosition(lineStarts, plCloseParen + 1)),
          patchedText,
        );
      }
    }
    const insertText = maskedInner.trim().length > 0 ? `${newPlacement}, ` : newPlacement;
    return TextEdit.insert(offsetToPosition(lineStarts, annInnerStart), insertText);
  }

  return TextEdit.insert(offsetToPosition(lineStarts, scannedComp.declEndOffset), ` annotation(${newPlacement})`);
}

function getPlacementEdit(lines: string[], classInstance: ModelicaClassInstance, item: PlacementItem): TextEdit | null {
  const component = Array.from(classInstance?.components ?? []).find((c) => modelicaIdentMatches(c.name, item.name));
  const isIconLayer = Boolean((item as PlacementItem & { isIconLayer?: boolean }).isIconLayer);
  const transformKey: "transformation" | "iconTransformation" = isIconLayer ? "iconTransformation" : "transformation";

  // Detect existing transform & flip from explicit item override or original annotation
  let flipX = false;
  let flipY = false;
  let existingOriginX = 0;
  let existingOriginY = 0;
  let existingWidth = 20;
  let existingHeight = 20;

  const placement: IPlacement | null =
    typeof component?.annotation === "function" ? (component.annotation("Placement") as IPlacement | null) : null;
  const layerTrans = isIconLayer ? placement?.iconTransformation : placement?.transformation;
  const extent = layerTrans?.extent ?? placement?.transformation?.extent;
  if (Array.isArray(layerTrans?.origin) && layerTrans.origin.length >= 2) {
    if (Number.isFinite(Number(layerTrans.origin[0]))) existingOriginX = Number(layerTrans.origin[0]);
    if (Number.isFinite(Number(layerTrans.origin[1]))) existingOriginY = Number(layerTrans.origin[1]);
  }
  let localMidX = 0;
  let localMidY = 0;
  if (extent && extent.length >= 2) {
    const [[x1, y1], [x2, y2]] = extent;
    if (Number.isFinite(x1) && Number.isFinite(x2)) {
      flipX = x1 > x2;
      if (Math.abs(x2 - x1) > 0) existingWidth = Math.abs(x2 - x1);
      if (layerTrans?.extent) localMidX = (x1 + x2) / 2;
    }
    if (Number.isFinite(y1) && Number.isFinite(y2)) {
      flipY = y1 > y2;
      if (Math.abs(y2 - y1) > 0) existingHeight = Math.abs(y2 - y1);
      if (layerTrans?.extent) localMidY = (y1 + y2) / 2;
    }
  }
  if (item.flipX !== undefined) flipX = Boolean(item.flipX);
  if (item.flipY !== undefined) flipY = Boolean(item.flipY);

  const safeW = Number.isFinite(item.width) ? item.width : existingWidth;
  const safeH = Number.isFinite(item.height) ? item.height : existingHeight;
  const w = Math.round(safeW);
  const h = Math.round(safeH);
  const originX =
    (Number.isFinite(item.x) ? Math.round(item.x + safeW / 2 - localMidX) : Math.round(existingOriginX)) || 0;
  const originY =
    (Number.isFinite(item.y) ? Math.round(-(item.y + safeH / 2) - localMidY) : Math.round(existingOriginY)) || 0;
  const existingRot = Number.isFinite(Number(layerTrans?.rotation)) ? Number(layerTrans?.rotation) : 0;
  const r = (Number.isFinite(item.rotation) ? Math.round(-(item.rotation ?? 0)) : Math.round(existingRot)) || 0;
  const rotationPart = r !== 0 ? `, rotation=${r}` : "";

  const minLx = localMidX - w / 2;
  const maxLx = localMidX + w / 2;
  const minLy = localMidY - h / 2;
  const maxLy = localMidY + h / 2;
  const ex1 = (flipX ? maxLx : minLx) || 0;
  const ex2 = (flipX ? minLx : maxLx) || 0;
  const ey1 = (flipY ? maxLy : minLy) || 0;
  const ey2 = (flipY ? minLy : maxLy) || 0;
  const newTransformationCore = `origin={${originX},${originY}}, extent={{${ex1},${ey1}},{${ex2},${ey2}}}${rotationPart}`;
  const newTransformCall = `${transformKey}(${newTransformationCore})`;
  const newPlacement = `Placement(${newTransformCall})`;

  const abstractNode = getAstNodeFromInstance(component);
  const compRange = getNodeRange(abstractNode);

  if (compRange) {
    const { startLine, startCol, endLine, endCol } = compRange;
    const text = getTextInRange(lines, startLine, startCol, endLine, endCol);
    const hasExactIdentifier = containsWholeWordOutsideStrings(maskModelicaCommentsAndStrings(text), item.name);

    if (hasExactIdentifier) {
      const annotationClause = getAnnotationClauseNode(abstractNode);
      const annRangeInfo = getNodeRange(annotationClause);

      if (annRangeInfo) {
        if (annotationClause) {
          const placementNode = findDescendantModification(annotationClause, "Placement");
          if (placementNode && placementNode.startPosition) {
            const plRange = getNodeRange(placementNode);
            const rawExistingPl = plRange
              ? getTextInRange(lines, plRange.startLine, plRange.startCol, plRange.endLine, plRange.endCol)
              : "";
            const patchedPlacement = rawExistingPl.trimStart().startsWith("Placement")
              ? patchExistingPlacementCall(rawExistingPl, transformKey, newTransformCall)
              : newPlacement;
            const patchRes = CstUnparser.patchAndUnparse({
              target: asUnparserNode(placementNode),
              replaceText: patchedPlacement,
            });
            const actualSlice = getTextInRange(
              lines,
              patchRes.edit.range.start.line,
              patchRes.edit.range.start.character,
              patchRes.edit.range.end.line,
              patchRes.edit.range.end.character,
            );
            if (
              actualSlice.trimStart().startsWith("Placement") ||
              (typeof placementNode.text === "string" &&
                placementNode.text.startsWith("Placement") &&
                actualSlice.includes("lacement("))
            ) {
              return TextEdit.replace(
                Range.create(
                  patchRes.edit.range.start.line,
                  patchRes.edit.range.start.character,
                  patchRes.edit.range.end.line,
                  patchRes.edit.range.end.character,
                ),
                patchRes.edit.newText,
              );
            }
          }

          const classModNode = annotationClause.children?.find((c) => Cst.ClassModification.is(asSyntaxNode(c)));
          if (classModNode && classModNode.children && classModNode.children.length > 0) {
            const cmRange = getNodeRange(classModNode);
            const cmSlice = cmRange
              ? getTextInRange(lines, cmRange.startLine, cmRange.startCol, cmRange.endLine, cmRange.endCol)
              : "";
            if (
              cmSlice.startsWith("(") &&
              !findKeywordCallOpenParen(maskModelicaCommentsAndStrings(cmSlice), "Placement")
            ) {
              const patchRes = CstUnparser.patchAndUnparse({
                target: asUnparserNode(classModNode),
                insertChildren: [
                  {
                    content: newPlacement,
                    position: "start",
                    separator: ", ",
                  },
                ],
              });
              return TextEdit.replace(
                Range.create(
                  patchRes.edit.range.start.line,
                  patchRes.edit.range.start.character,
                  patchRes.edit.range.end.line,
                  patchRes.edit.range.end.character,
                ),
                patchRes.edit.newText,
              );
            }
          }
        }
      }
    }
  }

  // Scanner-backed resolution: handles multi-line declarations, shifted lines, comments/strings, and syntax errors cleanly
  const docText = lines.join("\n");
  const layout = scanModelicaClassLayout(docText, classInstance?.name);
  const scannedComp = layout?.components.find((c) => modelicaIdentMatches(c.name, item.name));
  if (layout && scannedComp) {
    return applyScannedPlacementEdit(
      docText,
      layout.lineStarts,
      layout.maskedText,
      scannedComp,
      newPlacement,
      transformKey,
      newTransformCall,
    );
  }

  // Last-resort fallback for synthetic unit-test mock nodes without full Modelica class wrapper
  if (compRange) {
    const { startLine, startCol, endLine, endCol } = compRange;
    const text = getTextInRange(lines, startLine, startCol, endLine, endCol);
    if (!text.includes(item.name)) return null;
    const range = Range.create(startLine, startCol, endLine, endCol);
    const semiIndex = findStatementSemicolon(text);
    const insert = ` annotation(${newPlacement})`;
    if (semiIndex !== -1) {
      return TextEdit.replace(range, text.slice(0, semiIndex) + insert + text.slice(semiIndex));
    }
    return TextEdit.replace(range, text + insert);
  }

  return null;
}

/**
 * Only add a Placement annotation if the component doesn't already have one.
 * Used for connected components that weren't explicitly moved — we want to
 * "pin" their current position so autolayout doesn't shift them.
 */
function getPlacementEditIfMissing(
  lines: string[],
  classInstance: ModelicaClassInstance,
  item: PlacementItem,
): TextEdit | null {
  const component = Array.from(classInstance?.components ?? []).find((c) => modelicaIdentMatches(c.name, item.name));
  if (component) {
    const abstractNode = getAstNodeFromInstance(component);
    const annotationClause = getAnnotationClauseNode(abstractNode);
    if (annotationClause) {
      const placementNode = findDescendantModification(annotationClause, "Placement");
      if (placementNode) return null;
    }
    const compRange = getNodeRange(abstractNode);
    if (compRange) {
      const text = getTextInRange(lines, compRange.startLine, compRange.startCol, compRange.endLine, compRange.endCol);
      if (findKeywordCallOpenParen(maskModelicaCommentsAndStrings(text), "Placement")) return null;
    }
  }

  const docText = lines.join("\n");
  const layout = scanModelicaClassLayout(docText, classInstance?.name);
  const scannedComp = layout?.components.find((c) => modelicaIdentMatches(c.name, item.name));
  if (
    layout &&
    scannedComp &&
    scannedComp.annotationOpenParenOffset !== null &&
    scannedComp.annotationCloseParenOffset !== null
  ) {
    const maskedInner = layout.maskedText.slice(
      scannedComp.annotationOpenParenOffset + 1,
      scannedComp.annotationCloseParenOffset,
    );
    if (findKeywordCallOpenParen(maskedInner, "Placement")) return null;
  }

  // Component lacks Placement — add one using the current diagram position
  return getPlacementEdit(lines, classInstance, item);
}
