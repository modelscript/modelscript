// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EdgeUpdate as EdgeItem, PlacementItem } from "@modelscript/diagram/protocol";
import { CstDocumentSession, CstTransaction, type CstTextEdit } from "@modelscript/dsl/unparser";
import { Position, Range, TextEdit } from "vscode-languageserver-types";
import type { SyntaxNode } from "../../../src-gen/bindings.js";
import {
  buildFallbackClassInstance,
  computeMinimalNonOverlappingEdits,
  findBalancedClose,
  findKeywordCallOpenParen,
  healStrandedClassAnnotationsInText,
  offsetToPosition,
  scanModelicaClassLayout,
} from "../scanner.js";
import type { IDiagram, ModelicaClassInstance } from "../types.js";
import { computeComponentsDelete } from "./component-delete.js";
import { computeConnectInsert, computeConnectRemove, computeEdgePointEdits } from "./connect-and-edge-edits.js";
import { getAstNodeFromInstance, getNodeRange, type ModelicaWasmParserLike } from "./cst-helpers.js";
import { applyEditsToText } from "./identifiers-and-text.js";
import { computeDescriptionEdit, computeNameEdit } from "./name-and-description-edits.js";
import { computeParameterEdit } from "./parameter-edits.js";
import { computePlacementEdits } from "./placement-edits.js";
import { validatePostEditModelicaSyntax } from "./syntax-validation.js";

// ── Component Insert ──

export interface ComponentIconCoordinateSystem {
  extent?: [[number, number], [number, number]] | undefined;
  initialScale?: number | undefined;
}

export function computeComponentInsert(
  classInstance: ModelicaClassInstance,
  className: string,
  componentName: string,
  x: number,
  y: number,
  docText: string,
  componentIconCoord?: ComponentIconCoordinateSystem | null | undefined,
): TextEdit[] {
  const initialScale =
    componentIconCoord?.initialScale &&
    Number.isFinite(componentIconCoord.initialScale) &&
    componentIconCoord.initialScale > 0
      ? componentIconCoord.initialScale
      : 0.1;
  const extent = componentIconCoord?.extent;

  let width = 200;
  let height = 200;
  if (extent && extent.length >= 2 && extent[0] && extent[1]) {
    const extW = Math.abs(extent[1][0] - extent[0][0]);
    const extH = Math.abs(extent[1][1] - extent[0][1]);
    if (extW > 0 && Number.isFinite(extW)) width = extW;
    if (extH > 0 && Number.isFinite(extH)) height = extH;
  }
  const w = width * initialScale;
  const h = height * initialScale;

  const originX = Math.round(x);
  const originY = -Math.round(y);
  const annotation = `annotation(Placement(transformation(origin={${originX},${originY}}, extent={{-${w / 2},-${h / 2}},{${w / 2},${h / 2}}})))`;
  const componentDecl = `  ${className} ${componentName} ${annotation};\n`;

  const lines = docText.split("\n");
  const astNode = getAstNodeFromInstance(classInstance);
  const classRange = getNodeRange(astNode);
  const modelStartLine = classRange ? classRange.startLine : 0;

  // Canonical Modelica composition section ordering via comment/string-masked balanced scanner:
  // Always insert public component declarations strictly BEFORE:
  //   protected / initial equation / equation / initial algorithm / algorithm / external /
  //   trailing class-level annotation(...) / end <ClassName>;
  const layout = scanModelicaClassLayout(docText, classInstance?.name, classRange?.startLine);
  if (layout) {
    let boundaryOffset = layout.endKeywordOffset;

    for (const sec of layout.sections) {
      if (sec.kind !== "public" && sec.keywordOffset < boundaryOffset) {
        boundaryOffset = sec.keywordOffset;
      }
    }

    for (const ca of layout.classAnnotations) {
      if (!ca.isStrandedBeforeBodyElements && ca.keywordOffset < boundaryOffset) {
        boundaryOffset = ca.keywordOffset;
      }
    }

    const boundPos = offsetToPosition(layout.lineStarts, boundaryOffset);
    const boundLineText = lines[boundPos.line] ?? "";
    const prefixBeforeBound = boundLineText.slice(0, boundPos.character).trim();

    if (prefixBeforeBound.length > 0) {
      // Single-line header+boundary (e.g. `model M end M;` or `model M annotation(...); end M;`)
      return [TextEdit.insert(boundPos, "\n" + componentDecl)];
    }

    // Pure zero-length insert at column 0 of the boundary line so multiple component inserts
    // in the same batch never overwrite or cancel each other out.
    return [TextEdit.insert(Position.create(boundPos.line, 0), componentDecl)];
  }

  // Fallback when source lacks a balanced `model ... end ...` wrapper
  const modelEndLine = classRange ? Math.min(lines.length - 1, classRange.endLine) : lines.length - 1;
  const boundaryKeywords = [
    "protected",
    "initial equation",
    "initial algorithm",
    "equation",
    "algorithm",
    "external",
    "end",
  ];
  for (let i = modelStartLine + 1; i <= modelEndLine; i++) {
    const trimmed = lines[i]!.trim();
    if (boundaryKeywords.some((kw) => trimmed === kw || trimmed.startsWith(`${kw} `) || trimmed.startsWith(`${kw};`))) {
      return [TextEdit.insert(Position.create(i, 0), componentDecl)];
    }
  }

  return [];
}

// ── Diagram Coordinate System Edits (Bounds & Grid) ──

export interface CoordinateSystemEditOptions {
  extent?: [[number, number], [number, number]];
  grid?: [number, number];
  preserveAspectRatio?: boolean;
  initialScale?: number;
}

/**
 * Computes TextEdits to update, insert, or resize the diagram coordinate system
 * (extent, grid, aspect ratio, initialScale) in the Modelica source text.
 */
export function computeCoordinateSystemEdits(
  docText: string,
  classInstance: ModelicaClassInstance,
  options: CoordinateSystemEditOptions,
): TextEdit[] {
  const lines = docText.split("\n");
  const astNode = getAstNodeFromInstance(classInstance);
  const classRange = getNodeRange(astNode);

  // Build the new coordinateSystem(...) arguments string
  const formatCoordSys = (existing?: {
    extent?: [[number, number], [number, number]] | undefined;
    grid?: [number, number] | undefined;
    preserveAspectRatio?: boolean | undefined;
    initialScale?: number | undefined;
  }) => {
    const preserveAspectRatio =
      options.preserveAspectRatio !== undefined ? options.preserveAspectRatio : (existing?.preserveAspectRatio ?? true);
    const extent = options.extent ??
      existing?.extent ?? [
        [-100, -100],
        [100, 100],
      ];
    const grid = options.grid ?? existing?.grid;
    const initialScale = options.initialScale ?? existing?.initialScale;

    const parts: string[] = [];
    if (preserveAspectRatio !== undefined) {
      parts.push(`preserveAspectRatio = ${preserveAspectRatio}`);
    }
    if (extent) {
      parts.push(`extent = {{${extent[0][0]}, ${extent[0][1]}}, {${extent[1][0]}, ${extent[1][1]}}}`);
    }
    if (grid) {
      parts.push(`grid = {${grid[0]}, ${grid[1]}}`);
    }
    if (initialScale !== undefined) {
      parts.push(`initialScale = ${initialScale}`);
    }
    return `coordinateSystem(${parts.join(", ")})`;
  };

  const existingDiagram: IDiagram | null =
    typeof classInstance?.annotation === "function" ? (classInstance.annotation("Diagram") as IDiagram | null) : null;
  const existingCoordSys = existingDiagram?.coordinateSystem;
  const newCoordSysCall = formatCoordSys(existingCoordSys);

  const layout = scanModelicaClassLayout(docText, classInstance?.name, classRange?.startLine);
  if (layout) {
    const { lineStarts, maskedText, classAnnotations } = layout;

    // 1. Inspect ONLY standalone class-level annotation(...) clauses (never component or connect annotations,
    //    and never comments/strings) for an existing `Diagram(...)` modification.
    for (let idx = classAnnotations.length - 1; idx >= 0; idx--) {
      const ca = classAnnotations[idx]!;
      const annInnerStart = ca.openParenOffset + 1;
      const annClose = ca.closeParenOffset;
      const maskedAnnInner = maskedText.slice(annInnerStart, annClose);
      const diagramCall = findKeywordCallOpenParen(maskedAnnInner, "Diagram");
      if (!diagramCall) continue;

      const diagOpenOffset = annInnerStart + diagramCall.openParenIndex;
      const diagCloseOffset = findBalancedClose(maskedText, diagOpenOffset, annClose);
      if (diagCloseOffset === -1) continue;

      const diagInnerStart = diagOpenOffset + 1;
      const maskedDiagInner = maskedText.slice(diagInnerStart, diagCloseOffset);
      const csCall = findKeywordCallOpenParen(maskedDiagInner, "coordinateSystem");
      if (csCall) {
        const csStartOffset = diagInnerStart + csCall.startIndex;
        const csOpenOffset = diagInnerStart + csCall.openParenIndex;
        const csCloseOffset = findBalancedClose(maskedText, csOpenOffset, diagCloseOffset);
        if (csCloseOffset !== -1) {
          const startPos = offsetToPosition(lineStarts, csStartOffset);
          const endPos = offsetToPosition(lineStarts, csCloseOffset + 1);
          return [TextEdit.replace(Range.create(startPos, endPos), newCoordSysCall)];
        }
      }

      // Diagram(...) exists without coordinateSystem(...) — insert as first argument
      const insertPos = offsetToPosition(lineStarts, diagInnerStart);
      const hasDiagArgs = maskedDiagInner.trim().length > 0;
      const prefix = hasDiagArgs ? `${newCoordSysCall}, ` : newCoordSysCall;
      return [TextEdit.insert(insertPos, prefix)];
    }

    // 2. If a standalone class-level annotation(...) exists without Diagram(...), insert Diagram(...) into it
    if (classAnnotations.length > 0) {
      const targetAnn =
        [...classAnnotations].reverse().find((ca) => !ca.isStrandedBeforeBodyElements) ??
        classAnnotations[classAnnotations.length - 1]!;
      const annInnerStart = targetAnn.openParenOffset + 1;
      const hasAnnArgs = maskedText.slice(annInnerStart, targetAnn.closeParenOffset).trim().length > 0;
      const insertPos = offsetToPosition(lineStarts, annInnerStart);
      const toInsert = hasAnnArgs ? `Diagram(${newCoordSysCall}), ` : `Diagram(${newCoordSysCall})`;
      return [TextEdit.insert(insertPos, toInsert)];
    }

    // 3. No class-level annotation exists yet — insert right before `end <ClassName>;`
    const endPos = offsetToPosition(lineStarts, layout.endKeywordOffset);
    const endLineContent = lines[endPos.line] ?? "";
    const newClause = `  annotation(Diagram(${newCoordSysCall}));\n`;
    if (endLineContent.slice(0, endPos.character).trim() === "") {
      return [TextEdit.insert(Position.create(endPos.line, 0), newClause)];
    }
    return [TextEdit.insert(endPos, `\n${newClause}`)];
  }

  return [];
}

/**
 * Plans fast Modelica diagram edits (`move`, `resize`, `rotate`, `moveEdge`, `connect`, `disconnect`,
 * `reconnect`, `deleteComponents`, `updateName`, `updateDescription`, `updateParameter`, `updateProperty`)
 * directly against a live {@link CstDocumentSession}, coalescing all resulting edits through {@link CstTransaction}.
 * Returns `null` for actions requiring full workspace resolution (e.g. `addComponent`, icon primitive edits).
 */
export function planModelicaEditsOnSession(
  session: CstDocumentSession,
  actions: ReadonlyArray<Record<string, unknown>>,
  className?: string,
): { edits: CstTextEdit[]; hasStructural: boolean } | null {
  if (actions.length === 0) return { edits: [], hasStructural: false };

  // Defer workspace-dependent or icon-primitive actions to the LSP backend
  const unsupported = actions.some((a) => {
    const t = String(a["type"] ?? "");
    if (
      t === "addComponent" ||
      t === "addIconPrimitive" ||
      t === "updateIconPrimitive" ||
      t === "deleteIconPrimitive" ||
      t === "reorderIconPrimitive" ||
      t === "updateCoordinateSystem"
    ) {
      return true;
    }
    if (t === "move" && Array.isArray(a["items"])) {
      return (a["items"] as Array<{ name?: string }>).some((i) => i.name?.startsWith("__icon_gfx_"));
    }
    if (t === "resize" && a["item"]) {
      return String((a["item"] as { name?: string }).name ?? "").startsWith("__icon_gfx_");
    }
    if (t === "deleteComponents" && Array.isArray(a["names"])) {
      return (a["names"] as string[]).some((n) => n.startsWith("__icon_gfx_"));
    }
    return false;
  });
  if (unsupported) return null;

  const docText = session.text;
  const fallbackInstance = buildFallbackClassInstance(docText, className);
  if (!fallbackInstance) return null;

  const sessionCstRoot = session.isWasmBacked ? (session.rootNode as unknown as SyntaxNode) : null;
  const sessionParserCandidate = (session as unknown as { _parser?: unknown })._parser;
  const explicitParser =
    sessionParserCandidate && typeof (sessionParserCandidate as { parse?: unknown }).parse === "function"
      ? (sessionParserCandidate as ModelicaWasmParserLike)
      : null;

  let hasStructural = false;

  const commitValidatedEdits = (
    rawEdits: TextEdit[],
    candidateText: string,
  ): { edits: CstTextEdit[]; hasStructural: boolean } => {
    if (rawEdits.length === 0 || candidateText === docText) {
      return { edits: [], hasStructural: false };
    }
    const check = validatePostEditModelicaSyntax(docText, candidateText, explicitParser);
    if (!check.ok) {
      return { edits: [], hasStructural: false };
    }
    const tx = new CstTransaction(session);
    for (const e of rawEdits) {
      const startOff = session.positionToOffset(e.range.start);
      const endOff = session.positionToOffset(e.range.end);
      tx.replaceRange(startOff, endOff, e.newText);
    }
    return { edits: tx.commit().edits, hasStructural };
  };

  const runActionOnState = (
    act: Record<string, unknown>,
    curText: string,
    curInstance: ModelicaClassInstance,
    curRoot: SyntaxNode | null,
  ): TextEdit[] => {
    const t = String(act["type"] ?? "");
    if (t === "move" && Array.isArray(act["items"])) {
      return computePlacementEdits(curText, curInstance, act["items"] as PlacementItem[]);
    }
    if ((t === "resize" || t === "rotate") && act["item"]) {
      return computePlacementEdits(curText, curInstance, [act["item"] as PlacementItem]);
    }
    if (t === "moveEdge" && Array.isArray(act["edges"])) {
      return computeEdgePointEdits(curText.split("\n"), curInstance, act["edges"] as EdgeItem[]);
    }
    if (t === "connect" && typeof act["source"] === "string" && typeof act["target"] === "string") {
      hasStructural = true;
      return computeConnectInsert(
        curText,
        curInstance,
        act["source"],
        act["target"],
        act["points"] as Array<{ x: number; y: number }> | undefined,
        act["color"] as [number, number, number] | undefined,
      );
    }
    if (t === "disconnect" && typeof act["source"] === "string" && typeof act["target"] === "string") {
      hasStructural = true;
      return computeConnectRemove(curText, curInstance, act["source"], act["target"]);
    }
    if (t === "deleteComponents" && Array.isArray(act["names"])) {
      hasStructural = true;
      return computeComponentsDelete(curText, curInstance, act["names"] as string[], curRoot);
    }
    if (t === "updateName" && typeof act["oldName"] === "string" && typeof act["newName"] === "string") {
      hasStructural = true;
      return computeNameEdit(curInstance, act["oldName"], act["newName"], curText);
    }
    if (t === "updateDescription" && typeof act["name"] === "string" && typeof act["description"] === "string") {
      return computeDescriptionEdit(curText, curInstance, act["name"], act["description"]);
    }
    if (t === "updateParameter" && typeof act["name"] === "string" && typeof act["parameter"] === "string") {
      return computeParameterEdit(curInstance, act["name"], act["parameter"], String(act["value"] ?? ""), curText);
    }
    if (t === "updateProperty" && typeof act["name"] === "string" && typeof act["key"] === "string") {
      return computeParameterEdit(curInstance, act["name"], act["key"], String(act["value"] ?? ""), curText);
    }
    return [];
  };

  const isHealEligible = actions.some((a) => {
    const t = String(a["type"] ?? "");
    return t === "connect" || t === "reconnect" || t === "deleteComponents";
  });
  const needsSequentialDiff =
    actions.length > 1 || isHealEligible || actions.some((a) => String(a["type"] ?? "") === "reconnect");

  if (!needsSequentialDiff) {
    const singleEdits = runActionOnState(actions[0]!, docText, fallbackInstance, sessionCstRoot);
    const preview = applyEditsToText(docText, singleEdits);
    return commitValidatedEdits(singleEdits, preview);
  }

  // Apply multi-action / structural batches sequentially to a working copy so subsequent
  // actions see updated line offsets and sections, then emit minimal non-overlapping diff edits.
  let workingText = isHealEligible ? healStrandedClassAnnotationsInText(docText, className) : docText;
  let workingInstance: ModelicaClassInstance =
    workingText !== docText
      ? (buildFallbackClassInstance(workingText, className) ?? fallbackInstance)
      : fallbackInstance;

  const applyStepEdits = (stepEdits: TextEdit[]) => {
    if (stepEdits.length === 0) return;
    workingText = applyEditsToText(workingText, stepEdits);
    const refreshed = buildFallbackClassInstance(workingText, className);
    if (refreshed) {
      workingInstance = refreshed;
    }
  };

  for (const act of actions) {
    const t = String(act["type"] ?? "");
    if (
      t === "reconnect" &&
      typeof act["oldSource"] === "string" &&
      typeof act["oldTarget"] === "string" &&
      typeof act["newSource"] === "string" &&
      typeof act["newTarget"] === "string"
    ) {
      hasStructural = true;
      applyStepEdits(computeConnectRemove(workingText, workingInstance, act["oldSource"], act["oldTarget"]));
      applyStepEdits(
        computeConnectInsert(
          workingText,
          workingInstance,
          act["newSource"],
          act["newTarget"],
          act["points"] as Array<{ x: number; y: number }> | undefined,
          act["color"] as [number, number, number] | undefined,
        ),
      );
    } else {
      const stepRoot = workingText === docText ? sessionCstRoot : null;
      applyStepEdits(runActionOnState(act, workingText, workingInstance, stepRoot));
    }
  }

  const diffEdits = workingText !== docText ? computeMinimalNonOverlappingEdits(docText, workingText) : [];
  return commitValidatedEdits(diffEdits, workingText);
}
