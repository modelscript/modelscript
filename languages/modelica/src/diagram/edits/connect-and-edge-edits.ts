// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EdgeUpdate as EdgeItem } from "@modelscript/diagram/protocol";
import { CstUnparser } from "@modelscript/dsl";
import { Range, TextEdit } from "vscode-languageserver-types";
import { Cst } from "../../../src-gen/bindings.js";
import { isAsciiWhitespaceCode } from "../../flattener/expressions/index.js";
import { inferModelicaDomainColor } from "../data/ports-and-domains.js";
import {
  findBalancedClose,
  findKeywordCallOpenParen,
  maskModelicaCommentsAndStrings,
  offsetToPosition,
  scanModelicaClassLayout,
  type ScannedConnectStmt,
} from "../scanner.js";
import type { ModelicaClassInstance } from "../types.js";
import {
  asSyntaxNode,
  asUnparserNode,
  expandConnectStatementRange,
  findDescendantModification,
  getAnnotationClauseNode,
  getAstNodeFromInstance,
  getConnectEquationStatementNode,
  getConnectEquationsList,
  getNodeRange,
  type ConnectEquationLike,
} from "./cst-helpers.js";
import {
  endsWithModelicaLineComment,
  findKeywordBraceAssignmentStart,
  findMatchingParen,
  findStatementSemicolon,
  getTextInRange,
  makeDeleteRange,
  stripWhitespaceAroundDots,
} from "./identifiers-and-text.js";

/**
 * Updates or inserts `points={...}` inside an existing `Line(...)` modification while preserving
 * all other existing `Line` attributes (such as `color`, `thickness`, `pattern`, `smooth`, `arrow`).
 */
function updateLineAnnotationText(
  existingLineText: string | null | undefined,
  newPointsCore: string,
  fallbackColorCore: string,
): string {
  if (!existingLineText) {
    return `Line(${newPointsCore}, ${fallbackColorCore})`;
  }
  const trimmed = existingLineText.trim();
  const lineCall = findKeywordCallOpenParen(trimmed, "Line");
  if (!lineCall || lineCall.startIndex !== 0 || !trimmed.endsWith(")")) {
    return `Line(${newPointsCore}, ${fallbackColorCore})`;
  }

  const pointsAssign = findKeywordBraceAssignmentStart(trimmed, "points");
  if (pointsAssign) {
    const pStart = pointsAssign.startIndex;
    const openBraceIdx = pointsAssign.openBraceIndex;
    let depth = 0;
    let pEnd = -1;
    for (let i = openBraceIdx; i < trimmed.length; i++) {
      if (trimmed[i] === "{") depth++;
      else if (trimmed[i] === "}") {
        depth--;
        if (depth === 0) {
          pEnd = i;
          break;
        }
      }
    }
    if (pEnd !== -1) {
      return trimmed.slice(0, pStart) + newPointsCore + trimmed.slice(pEnd + 1);
    }
  }

  const innerStart = lineCall.openParenIndex + 1;
  const innerContent = trimmed.slice(innerStart, -1).trim();
  if (innerContent.length === 0) {
    return `Line(${newPointsCore}, ${fallbackColorCore})`;
  }
  return `Line(${newPointsCore}, ${innerContent})`;
}

function rewriteAnnotationLineInText(
  src: string,
  newPointsCore: string,
  colorCore: string,
  defaultLineAnnotation: string,
  annCall: { startIndex: number; openParenIndex: number },
): string | null {
  const annContentStart = annCall.openParenIndex + 1;
  const annEndIndex = findMatchingParen(src, annContentStart);
  if (annEndIndex === -1) return null;

  const annotationContent = src.substring(annContentStart, annEndIndex);
  const contentMasked = maskModelicaCommentsAndStrings(annotationContent);

  const lineCall = findKeywordCallOpenParen(contentMasked, "Line");
  if (lineCall) {
    const lineStart = lineCall.startIndex;
    const lineInner = lineCall.openParenIndex + 1;
    const lineEnd = findMatchingParen(annotationContent, lineInner);
    if (lineEnd !== -1) {
      const existingLine = annotationContent.substring(lineStart, lineEnd + 1);
      const updatedLine = updateLineAnnotationText(existingLine, newPointsCore, colorCore);
      return src.substring(0, annContentStart + lineStart) + updatedLine + src.substring(annContentStart + lineEnd + 1);
    }
  }

  const trimmed = annotationContent.trim();
  const hasRealContent = contentMasked.trim().length > 0;
  const lineBreakIfComment = endsWithModelicaLineComment(trimmed) ? "\n" : "";
  const separator = hasRealContent ? ", " : trimmed.length > 0 && !lineBreakIfComment ? " " : "";
  return (
    src.substring(0, annContentStart) +
    trimmed +
    lineBreakIfComment +
    separator +
    defaultLineAnnotation +
    src.substring(annEndIndex)
  );
}

// ── Add connect equation ──

function findInsertLineBeforeClassAnnotation(lines: string[], endRow: number, modelStartLine: number): number {
  let insertLine = endRow;
  let parenBalance = 0;
  for (let j = endRow - 1; j >= modelStartLine; j--) {
    const trimmed = (lines[j] ?? "").trim();
    if (trimmed === "") continue;
    for (let k = trimmed.length - 1; k >= 0; k--) {
      if (trimmed[k] === ")") parenBalance++;
      else if (trimmed[k] === "(") parenBalance--;
    }
    if (trimmed.startsWith("annotation") && parenBalance <= 0) {
      insertLine = j;
      parenBalance = 0;
    } else if (parenBalance <= 0) {
      break;
    }
  }
  return insertLine;
}

export function computeConnectInsert(
  docText: string,
  classInstance: ModelicaClassInstance,
  source: string,
  target: string,
  points?: { x: number; y: number }[],
  color?: [number, number, number],
): TextEdit[] {
  const lines = docText.split("\n");

  const effectiveColor = color ?? inferModelicaDomainColor(source, target, classInstance);
  const colorStr = `{${effectiveColor[0]}, ${effectiveColor[1]}, ${effectiveColor[2]}}`;

  const annotation =
    points && points.length > 0
      ? ` annotation(Line(points={${points.map((p) => `{${p.x},${p.y}}`).join(", ")}}, color=${colorStr}))`
      : ` annotation(Line(color=${colorStr}))`;
  const connectEq = `  connect(${source}, ${target})${annotation};\n`;

  const astNode = getAstNodeFromInstance(classInstance);
  const classRange = getNodeRange(astNode);
  const modelStartLine = classRange ? classRange.startLine : undefined;

  const layout = scanModelicaClassLayout(docText, classInstance?.name, modelStartLine);
  if (layout) {
    // 1. Check for an existing regular (non-initial) `equation` section
    const eqSections = layout.sections.filter((s) => s.kind === "equation");
    const targetEqSec = eqSections.length > 0 ? eqSections[eqSections.length - 1]! : null;

    if (targetEqSec) {
      const endBoundPos = offsetToPosition(layout.lineStarts, targetEqSec.endOffset);
      const bodyMasked = layout.maskedText.slice(targetEqSec.headerEndOffset, targetEqSec.endOffset);
      let lastNonWsRel = bodyMasked.length - 1;
      while (lastNonWsRel >= 0 && bodyMasked[lastNonWsRel]! <= " ") {
        lastNonWsRel--;
      }

      if (lastNonWsRel < 0) {
        // Empty `equation` section
        if (targetEqSec.startLine < endBoundPos.line) {
          return [TextEdit.insert({ line: targetEqSec.startLine + 1, character: 0 }, connectEq)];
        }
        return [TextEdit.insert(endBoundPos, `\n${connectEq}`)];
      }

      const lastCodeEndOffset = targetEqSec.headerEndOffset + lastNonWsRel + 1;
      // Advance past any trailing comments (e.g. `/* ... */` or `// ...`) inside targetEqSec
      // so we never insert a `connect(...)` statement inside a multi-line block comment.
      let safeOffset = lastCodeEndOffset;
      while (safeOffset < targetEqSec.endOffset) {
        const ch = docText[safeOffset]!;
        if (ch === " " || ch === "\t" || ch === "\r") {
          safeOffset++;
          continue;
        }
        if (ch === "\n") {
          // Stop at the first newline after code/comments unless a comment immediately follows on the next line
          let peek = safeOffset + 1;
          while (
            peek < targetEqSec.endOffset &&
            (docText[peek] === " " || docText[peek] === "\t" || docText[peek] === "\r")
          ) {
            peek++;
          }
          if (
            peek < targetEqSec.endOffset &&
            docText[peek] === "/" &&
            (docText[peek + 1] === "/" || docText[peek + 1] === "*")
          ) {
            safeOffset = peek;
            continue;
          }
          break;
        }
        if (ch === "/" && docText[safeOffset + 1] === "/") {
          const nl = docText.indexOf("\n", safeOffset + 2);
          safeOffset = nl === -1 || nl >= targetEqSec.endOffset ? targetEqSec.endOffset : nl;
          break;
        }
        if (ch === "/" && docText[safeOffset + 1] === "*") {
          const closeIdx = docText.indexOf("*/", safeOffset + 2);
          safeOffset = closeIdx === -1 ? targetEqSec.endOffset : Math.min(closeIdx + 2, targetEqSec.endOffset);
          continue;
        }
        break;
      }

      if (safeOffset >= targetEqSec.endOffset) {
        const beforeEndBound = (lines[endBoundPos.line] ?? "").slice(0, endBoundPos.character).trim();
        if (beforeEndBound === "") {
          return [TextEdit.insert({ line: endBoundPos.line, character: 0 }, connectEq)];
        }
        return [TextEdit.insert(endBoundPos, `\n${connectEq}`)];
      }

      const safePos = offsetToPosition(layout.lineStarts, safeOffset);
      const restOfLine = layout.maskedText.slice(safeOffset).split("\n", 1)[0]!.trim();

      if (restOfLine === "") {
        return [TextEdit.insert({ line: safePos.line + 1, character: 0 }, connectEq)];
      }
      return [TextEdit.insert(safePos, `\n${connectEq.trimEnd()}`)];
    }

    // 2. No regular `equation` section exists: insert BEFORE `external`, non-stranded class `annotation(...)`, or `end <ClassName>;`
    let boundaryOffset = layout.endKeywordOffset;
    for (const sec of layout.sections) {
      if (sec.kind === "external" && sec.keywordOffset < boundaryOffset) {
        boundaryOffset = sec.keywordOffset;
      }
    }
    for (const ca of layout.classAnnotations) {
      if (!ca.isStrandedBeforeBodyElements && ca.keywordOffset < boundaryOffset) {
        boundaryOffset = ca.keywordOffset;
      }
    }

    const boundPos = offsetToPosition(layout.lineStarts, boundaryOffset);
    const beforeOnLine = (lines[boundPos.line] ?? "").slice(0, boundPos.character).trim();
    if (beforeOnLine === "" && boundPos.line > layout.startLine) {
      return [TextEdit.insert({ line: boundPos.line, character: 0 }, `equation\n${connectEq}`)];
    }
    return [TextEdit.insert(boundPos, `\nequation\n${connectEq}`)];
  }

  // Fallback when document has no parseable class header at all
  const fallbackStart = classRange ? classRange.startLine : 0;
  const fallbackEnd = classRange ? classRange.endLine : lines.length - 1;
  for (let i = fallbackEnd; i >= fallbackStart; i--) {
    if (lines[i]!.trim().startsWith("end")) {
      const insertLine = findInsertLineBeforeClassAnnotation(lines, i, fallbackStart);
      return [TextEdit.insert({ line: insertLine, character: 0 }, `equation\n${connectEq}`)];
    }
  }

  return [];
}

// ── Remove connect equation ──

export function getConnectEndpoints(ce: ConnectEquationLike): { source: string; target: string } {
  const source =
    ce.lhs ?? ce.componentReference1?.parts?.map((c) => c.identifier?.text ?? c.text ?? "")?.join(".") ?? "";
  const target =
    ce.rhs ?? ce.componentReference2?.parts?.map((c) => c.identifier?.text ?? c.text ?? "")?.join(".") ?? "";
  return { source, target };
}

function findBestConnectMatch<T>(
  items: T[],
  getEndpointsFn: (item: T) => { source: string; target: string },
  source: string,
  target: string,
  used?: Set<T>,
): T | undefined {
  const exact = items.find((item) => {
    if (used?.has(item)) return false;
    const { source: c1, target: c2 } = getEndpointsFn(item);
    return c1 === source && c2 === target;
  });
  if (exact) return exact;
  return items.find((item) => {
    if (used?.has(item)) return false;
    const { source: c1, target: c2 } = getEndpointsFn(item);
    return c1 === target && c2 === source;
  });
}

function verifyConnectSliceMatches(slice: string, source: string, target: string): boolean {
  const masked = maskModelicaCommentsAndStrings(slice);
  if (!findKeywordCallOpenParen(masked, "connect")) return false;
  const norm = stripWhitespaceAroundDots(slice);
  return norm.includes(source) && norm.includes(target);
}

export function computeConnectRemove(
  docText: string,
  classInstance: ModelicaClassInstance,
  source: string,
  target: string,
): TextEdit[] {
  const lines = docText.split("\n");

  const connectEqs = getConnectEquationsList(classInstance);
  const connectEq = findBestConnectMatch(connectEqs, getConnectEndpoints, source, target);

  if (connectEq) {
    const eqNode = getConnectEquationStatementNode(connectEq);
    const rawRange = getNodeRange(eqNode);
    if (rawRange) {
      const eqRange = expandConnectStatementRange(lines, rawRange);
      const slice = getTextInRange(lines, eqRange.startLine, eqRange.startCol, eqRange.endLine, eqRange.endCol);
      if (verifyConnectSliceMatches(slice, source, target)) {
        return [makeDeleteRange(lines, eqRange.startLine, eqRange.startCol, eqRange.endLine, eqRange.endCol)];
      }
    }
  }

  // Scanner fallback (handles stale CST offsets or syntax errors)
  const layout = scanModelicaClassLayout(docText, classInstance?.name);
  if (layout) {
    const scannedConn = findBestConnectMatch(
      layout.connects,
      (c) => ({ source: c.source, target: c.target }),
      source,
      target,
    );
    if (scannedConn) {
      const sPos = offsetToPosition(layout.lineStarts, scannedConn.startOffset);
      const ePos = offsetToPosition(layout.lineStarts, scannedConn.statementEndOffset);
      return [makeDeleteRange(lines, sPos.line, sPos.character, ePos.line, ePos.character)];
    }
  }

  return [];
}

// ── Update edge points (Line annotation on connect equations) ──

function applyScannedConnectPointEdit(
  docText: string,
  lineStarts: number[],
  maskedText: string,
  scannedConn: ScannedConnectStmt,
  newPointsCore: string,
  colorCore: string,
  defaultLineAnnotation: string,
): TextEdit {
  if (scannedConn.annotationOpenParenOffset !== null && scannedConn.annotationCloseParenOffset !== null) {
    const annInnerStart = scannedConn.annotationOpenParenOffset + 1;
    const annClose = scannedConn.annotationCloseParenOffset;
    const maskedInner = maskedText.slice(annInnerStart, annClose);
    const lnCall = findKeywordCallOpenParen(maskedInner, "Line");
    if (lnCall) {
      const lnStartOff = annInnerStart + lnCall.startIndex;
      const lnOpenParen = annInnerStart + lnCall.openParenIndex;
      const lnCloseParen = findBalancedClose(maskedText, lnOpenParen, annClose);
      if (lnCloseParen !== -1) {
        const existingLine = docText.slice(lnStartOff, lnCloseParen + 1);
        const updatedLine = updateLineAnnotationText(existingLine, newPointsCore, colorCore);
        return TextEdit.replace(
          Range.create(offsetToPosition(lineStarts, lnStartOff), offsetToPosition(lineStarts, lnCloseParen + 1)),
          updatedLine,
        );
      }
    }
    const insertText = maskedInner.trim().length > 0 ? `, ${defaultLineAnnotation}` : defaultLineAnnotation;
    return TextEdit.insert(offsetToPosition(lineStarts, annClose), insertText);
  }

  // Insert `annotation(Line(...))` AFTER any optional description string (`connect(a, b) "desc" annotation(...)`) and before `;`!
  let insertOffset = scannedConn.closeConnectParenOffset + 1;
  if (scannedConn.hasSemicolon && scannedConn.statementEndOffset > insertOffset) {
    let beforeSemi = scannedConn.statementEndOffset - 1;
    while (beforeSemi > insertOffset && isAsciiWhitespaceCode(maskedText.charCodeAt(beforeSemi - 1))) {
      beforeSemi--;
    }
    insertOffset = beforeSemi;
  } else if (!scannedConn.hasSemicolon && scannedConn.statementEndOffset > insertOffset) {
    insertOffset = scannedConn.statementEndOffset;
  }
  return TextEdit.insert(offsetToPosition(lineStarts, insertOffset), ` annotation(${defaultLineAnnotation})`);
}

export function computeEdgePointEdits(
  lines: string[],
  classInstance: ModelicaClassInstance,
  edges: EdgeItem[],
): TextEdit[] {
  const edits: TextEdit[] = [];
  const seen = new Set<string>();
  const usedCstConnects = new Set<ConnectEquationLike>();
  const usedScannedConnects = new Set<ScannedConnectStmt>();

  const docText = lines.join("\n");
  let cachedLayout: ReturnType<typeof scanModelicaClassLayout> | undefined;
  const getLayout = () => {
    if (cachedLayout === undefined) {
      cachedLayout = scanModelicaClassLayout(docText, classInstance?.name);
    }
    return cachedLayout;
  };

  const connectEqs = getConnectEquationsList(classInstance);

  for (const edge of edges) {
    const pointsStr = `{${edge.points.map((p) => `{${p.x},${p.y}}`).join(", ")}}`;
    const newPointsCore = `points=${pointsStr}`;
    const inferredColor = inferModelicaDomainColor(edge.source, edge.target, classInstance);
    const colorCore = `color={${inferredColor[0]}, ${inferredColor[1]}, ${inferredColor[2]}}`;
    const defaultLineAnnotation = `Line(${newPointsCore}, ${colorCore})`;

    const connectEq = findBestConnectMatch(connectEqs, getConnectEndpoints, edge.source, edge.target, usedCstConnects);
    if (connectEq) {
      usedCstConnects.add(connectEq);
    }

    const eqNode = getConnectEquationStatementNode(connectEq);
    const rawRange = getNodeRange(eqNode);
    let handledViaCst = false;

    if (rawRange) {
      const eqRange = expandConnectStatementRange(lines, rawRange);
      const { startLine, startCol, endLine, endCol } = eqRange;
      const key = `${startLine}:${startCol}`;
      const text = getTextInRange(lines, startLine, startCol, endLine, endCol);

      if (!seen.has(key) && verifyConnectSliceMatches(text, edge.source, edge.target)) {
        seen.add(key);
        const range = Range.create(startLine, startCol, endLine, endCol);
        let newText = text;

        const annotationClause = getAnnotationClauseNode(eqNode);
        const annRangeInfo = getNodeRange(annotationClause);

        if (annRangeInfo) {
          if (annotationClause) {
            const lineNode = findDescendantModification(annotationClause, "Line");
            if (lineNode && lineNode.startPosition) {
              const lineNodeRange = getNodeRange(lineNode);
              const sliceInDoc = lineNodeRange
                ? getTextInRange(
                    lines,
                    lineNodeRange.startLine,
                    lineNodeRange.startCol,
                    lineNodeRange.endLine,
                    lineNodeRange.endCol,
                  )
                : "";
              if (sliceInDoc.trimStart().startsWith("Line")) {
                const existingLineText = sliceInDoc || lineNode.text || null;
                const updatedLineAnnotation = updateLineAnnotationText(existingLineText, newPointsCore, colorCore);
                const patchRes = CstUnparser.patchAndUnparse({
                  target: asUnparserNode(lineNode),
                  replaceText: updatedLineAnnotation,
                });
                edits.push(
                  TextEdit.replace(
                    Range.create(
                      patchRes.edit.range.start.line,
                      patchRes.edit.range.start.character,
                      patchRes.edit.range.end.line,
                      patchRes.edit.range.end.character,
                    ),
                    patchRes.edit.newText,
                  ),
                );
                handledViaCst = true;
              }
            }

            if (!handledViaCst) {
              const classModNode = annotationClause.children?.find((c) => Cst.ClassModification.is(asSyntaxNode(c)));
              if (classModNode && classModNode.children && classModNode.children.length > 0) {
                const cmRange = getNodeRange(classModNode);
                const cmSlice = cmRange
                  ? getTextInRange(lines, cmRange.startLine, cmRange.startCol, cmRange.endLine, cmRange.endCol)
                  : "";
                if (
                  cmSlice.startsWith("(") &&
                  !findKeywordCallOpenParen(maskModelicaCommentsAndStrings(cmSlice), "Line")
                ) {
                  const patchRes = CstUnparser.patchAndUnparse({
                    target: asUnparserNode(classModNode),
                    insertChildren: [
                      {
                        content: defaultLineAnnotation,
                        position: "end",
                        separator: ", ",
                      },
                    ],
                  });
                  edits.push(
                    TextEdit.replace(
                      Range.create(
                        patchRes.edit.range.start.line,
                        patchRes.edit.range.start.character,
                        patchRes.edit.range.end.line,
                        patchRes.edit.range.end.character,
                      ),
                      patchRes.edit.newText,
                    ),
                  );
                  handledViaCst = true;
                }
              }
            }
          }

          if (!handledViaCst) {
            const annRange = Range.create(
              annRangeInfo.startLine,
              annRangeInfo.startCol,
              annRangeInfo.endLine,
              annRangeInfo.endCol,
            );
            const annText = getTextInRange(
              lines,
              annRangeInfo.startLine,
              annRangeInfo.startCol,
              annRangeInfo.endLine,
              annRangeInfo.endCol,
            );
            const annCall = findKeywordCallOpenParen(maskModelicaCommentsAndStrings(annText), "annotation");
            if (annCall) {
              const rewritten = rewriteAnnotationLineInText(
                annText,
                newPointsCore,
                colorCore,
                defaultLineAnnotation,
                annCall,
              );
              if (rewritten !== null) {
                newText = rewritten;
                if (newText !== annText) {
                  edits.push(TextEdit.replace(annRange, newText));
                }
                handledViaCst = true;
              }
            }
          }
        } else {
          const textMasked = maskModelicaCommentsAndStrings(text);
          const annCall = findKeywordCallOpenParen(textMasked, "annotation");
          if (annCall) {
            const rewritten = rewriteAnnotationLineInText(
              text,
              newPointsCore,
              colorCore,
              defaultLineAnnotation,
              annCall,
            );
            if (rewritten !== null) {
              newText = rewritten;
              if (newText !== text) {
                edits.push(TextEdit.replace(range, newText));
              }
              handledViaCst = true;
            }
          } else {
            const semiIndex = findStatementSemicolon(text);
            const insert = ` annotation(${defaultLineAnnotation})`;
            newText = semiIndex !== -1 ? text.slice(0, semiIndex) + insert + text.slice(semiIndex) : text + insert;
            if (newText !== text) {
              edits.push(TextEdit.replace(range, newText));
            }
            handledViaCst = true;
          }
        }
      }
    }

    if (!handledViaCst) {
      const layout = getLayout();
      if (layout) {
        const scannedConn = findBestConnectMatch(
          layout.connects,
          (c) => ({ source: c.source, target: c.target }),
          edge.source,
          edge.target,
          usedScannedConnects,
        );
        if (scannedConn) {
          usedScannedConnects.add(scannedConn);
          const pos = offsetToPosition(layout.lineStarts, scannedConn.startOffset);
          const key = `${pos.line}:${pos.character}`;
          if (!seen.has(key)) {
            seen.add(key);
            edits.push(
              applyScannedConnectPointEdit(
                docText,
                layout.lineStarts,
                layout.maskedText,
                scannedConn,
                newPointsCore,
                colorCore,
                defaultLineAnnotation,
              ),
            );
          }
        }
      }
    }
  }

  return edits;
}
