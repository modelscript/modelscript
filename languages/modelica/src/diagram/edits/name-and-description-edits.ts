// SPDX-License-Identifier: AGPL-3.0-or-later

import { Range, TextEdit } from "vscode-languageserver-types";
import { Cst } from "../../../src-gen/bindings.js";
import { isAsciiIdentContinue, isAsciiWhitespaceCode } from "../../flattener/expressions/index.js";
import { offsetToPosition, scanModelicaClassLayout } from "../scanner.js";
import type { ModelicaClassInstance } from "../types.js";
import {
  asSyntaxNode,
  getAstNodeFromInstance,
  getDeclarationIdentNode,
  getDeclarationNode,
  getModificationNode,
  getNodeRange,
  getSubscriptsNode,
  type EditableSyntaxNode,
} from "./cst-helpers.js";
import {
  deduplicateAndSort,
  formatModelicaIdentifier,
  getTextInRange,
  modelicaIdentMatches,
} from "./identifiers-and-text.js";

function collectClassBodyReferenceRenameEdits(
  layout: ReturnType<typeof scanModelicaClassLayout> & object,
  oldName: string,
  newName: string,
  alreadyHandled: Array<{ start: number; end: number }>,
): TextEdit[] {
  const edits: TextEdit[] = [];
  const { maskedText, lineStarts, headerEndOffset, endKeywordOffset } = layout;
  const bodyStart = Math.max(0, headerEndOffset);
  const bodyEnd = Math.min(maskedText.length, endKeywordOffset);
  if (bodyEnd <= bodyStart) return edits;

  // Exclude class/component/connect annotation(...) blocks and connect(...) headers
  const excluded: Array<{ start: number; end: number }> = [...alreadyHandled];
  for (const ca of layout.classAnnotations) {
    excluded.push({ start: ca.keywordOffset, end: ca.statementEndOffset });
  }
  for (const comp of layout.components) {
    if (comp.annotationKeywordOffset !== null && comp.annotationCloseParenOffset !== null) {
      excluded.push({ start: comp.annotationKeywordOffset, end: comp.annotationCloseParenOffset + 1 });
    }
  }
  for (const conn of layout.connects) {
    excluded.push({ start: conn.startOffset, end: conn.closeConnectParenOffset + 1 });
    if (conn.annotationKeywordOffset !== null && conn.annotationCloseParenOffset !== null) {
      excluded.push({ start: conn.annotationKeywordOffset, end: conn.annotationCloseParenOffset + 1 });
    }
  }

  const isExcluded = (start: number, end: number) => excluded.some((r) => start < r.end && end > r.start);

  const isInPublicOrProtectedHeader = (offset: number) => {
    let activeKind = "public";
    for (const sec of layout.sections) {
      if (sec.keywordOffset <= offset) activeKind = sec.kind;
      else break;
    }
    return activeKind === "public" || activeKind === "protected";
  };

  let parenDepth = 0;
  let i = bodyStart;
  while (i < bodyEnd) {
    const ch = maskedText[i]!;
    if (ch === "(") {
      parenDepth++;
      i++;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      i++;
      continue;
    }

    const prevOk = i === 0 || (!isAsciiIdentContinue(maskedText.charCodeAt(i - 1)) && maskedText[i - 1] !== "'");
    const nextIdx = i + oldName.length;
    const nextOk =
      nextIdx >= maskedText.length ||
      (!isAsciiIdentContinue(maskedText.charCodeAt(nextIdx)) && maskedText[nextIdx] !== "'");
    if (maskedText.startsWith(oldName, i) && prevOk && nextOk) {
      const matchEnd = nextIdx;
      if (!isExcluded(i, matchEnd)) {
        // Check preceding non-whitespace character: never rename dotted member accesses (other.oldName)
        let prev = i - 1;
        while (prev >= bodyStart && isAsciiWhitespaceCode(maskedText.charCodeAt(prev))) prev--;
        const isDottedMember = prev >= bodyStart && maskedText[prev] === ".";

        // Check if match is an LHS parameter modification key like `Comp c(oldName = 5)`
        let next = matchEnd;
        while (next < bodyEnd && isAsciiWhitespaceCode(maskedText.charCodeAt(next))) next++;
        const isAssignEq =
          next < bodyEnd && maskedText[next] === "=" && maskedText[next + 1] !== "=" && maskedText[prev] !== ":"; // ignore `:=` equation context safely covered by section check
        const isModLhsKey = isAssignEq && parenDepth > 0 && isInPublicOrProtectedHeader(i);

        // Do not rename a sibling component's declarator name if one somehow shared the identifier
        if (!isDottedMember && !isModLhsKey) {
          edits.push(
            TextEdit.replace(
              Range.create(offsetToPosition(lineStarts, i), offsetToPosition(lineStarts, matchEnd)),
              newName,
            ),
          );
          alreadyHandled.push({ start: i, end: matchEnd });
        }
      }
      i = matchEnd;
      continue;
    }

    i++;
  }

  return edits;
}

export function computeNameEdit(
  classInstance: ModelicaClassInstance,
  oldName: string,
  newName: string,
  docText?: string,
): TextEdit[] {
  const trimmedOld = oldName.trim();
  const formattedNew = formatModelicaIdentifier(newName);
  if (!trimmedOld || !formattedNew) return [];
  if (trimmedOld === formattedNew) return [];

  const effectiveDocText = docText ?? getAstNodeFromInstance(classInstance)?.tree?.sourceCode ?? undefined;

  if (effectiveDocText) {
    const layout = scanModelicaClassLayout(effectiveDocText, classInstance?.name);
    const scannedComp = layout?.components.find((c) => modelicaIdentMatches(c.name, trimmedOld));
    if (layout && scannedComp) {
      const actualOldToken = effectiveDocText.slice(scannedComp.identStartOffset, scannedComp.identEndOffset);
      if (actualOldToken === formattedNew) return [];

      const edits: TextEdit[] = [
        TextEdit.replace(
          Range.create(
            offsetToPosition(layout.lineStarts, scannedComp.identStartOffset),
            offsetToPosition(layout.lineStarts, scannedComp.identEndOffset),
          ),
          formattedNew,
        ),
      ];
      const handledSpans: Array<{ start: number; end: number }> = [];
      // Protect all component declaration type specifiers and identifier headers from body-ref sweeps
      for (const comp of layout.components) {
        handledSpans.push({
          start: comp.declStartOffset,
          end: comp.subscriptsEndOffset ?? comp.identEndOffset,
        });
      }

      const candidateOldTokens = actualOldToken !== trimmedOld ? [actualOldToken, trimmedOld] : [actualOldToken];

      // Also update all connect(oldName.port, ...) / connect(oldName, ...) / connect('old'.p, ...) references in the class!
      const replaceEndpointPrefix = (refStart: number, refEnd: number) => {
        const rawRef = effectiveDocText.slice(refStart, refEnd);
        for (const cand of candidateOldTokens) {
          if (rawRef.startsWith(cand)) {
            let after = cand.length;
            while (after < rawRef.length && isAsciiWhitespaceCode(rawRef.charCodeAt(after))) after++;
            if (after === rawRef.length || rawRef[after] === "." || rawRef[after] === "[") {
              edits.push(
                TextEdit.replace(
                  Range.create(
                    offsetToPosition(layout.lineStarts, refStart),
                    offsetToPosition(layout.lineStarts, refStart + cand.length),
                  ),
                  formattedNew,
                ),
              );
              handledSpans.push({ start: refStart, end: refStart + cand.length });
              return;
            }
          }
        }
      };

      for (const conn of layout.connects) {
        replaceEndpointPrefix(conn.lhsStartOffset, conn.lhsEndOffset);
        replaceEndpointPrefix(conn.rhsStartOffset, conn.rhsEndOffset);
      }

      // Safely rename whole-word non-dotted references inside equation/algorithm/modifier RHS expressions
      for (const cand of candidateOldTokens) {
        edits.push(...collectClassBodyReferenceRenameEdits(layout, cand, formattedNew, handledSpans));
      }

      return deduplicateAndSort(edits);
    }
  }

  const component = Array.from(classInstance?.components ?? []).find((c) => modelicaIdentMatches(c.name, trimmedOld));
  if (!component) return [];

  const abstractNode = getAstNodeFromInstance(component);
  const identNode = getDeclarationIdentNode(abstractNode);
  const identRange = getNodeRange(identNode);
  if (identRange) {
    return [
      TextEdit.replace(
        Range.create(identRange.startLine, identRange.startCol, identRange.endLine, identRange.endCol),
        formattedNew,
      ),
    ];
  }
  return [];
}

function findDescriptionStringNode(node: EditableSyntaxNode | null | undefined): EditableSyntaxNode | null {
  if (!node) return null;
  const isString = (n: EditableSyntaxNode | null | undefined): boolean =>
    Cst.DescriptionString.is(asSyntaxNode(n)) || Cst.StringLiteral.is(asSyntaxNode(n));

  if (isString(node)) return node;

  // Search direct children first
  for (const child of node.children || []) {
    if (isString(child)) return child;
  }

  // If there is a description node, search within it (specifically avoiding annotation_clause)
  const descNode =
    node.description ??
    (Cst.ComponentDeclaration.is(asSyntaxNode(node))
      ? Cst.ComponentDeclaration.description(asSyntaxNode(node))
      : null) ??
    (node.children || []).find((c) => Cst.Description.is(asSyntaxNode(c)));
  if (descNode) {
    if (isString(descNode)) return descNode;
    for (const child of descNode.children || []) {
      if (isString(child)) return child;
    }
  }

  return null;
}

export function computeDescriptionEdit(
  docText: string,
  classInstance: ModelicaClassInstance,
  componentName: string,
  newDescription: string,
): TextEdit[] {
  const escapedDescription = newDescription.replaceAll("\\", "\\\\").replaceAll('"', '\\"').replace(/\r?\n/g, "\\n");
  const component = Array.from(classInstance?.components ?? []).find((c) =>
    modelicaIdentMatches(c.name, componentName),
  );

  if (component) {
    const abstractNode = getAstNodeFromInstance(component);
    const descriptionNode = findDescriptionStringNode(abstractNode);
    const descRange = getNodeRange(descriptionNode);

    if (descRange) {
      const lines = docText.split("\n");
      const curSlice = getTextInRange(
        lines,
        descRange.startLine,
        descRange.startCol,
        descRange.endLine,
        descRange.endCol,
      );
      if (curSlice.startsWith('"')) {
        if (newDescription === "") {
          const lineContent = lines[descRange.startLine]!;
          let col = descRange.startCol - 1;
          while (col >= 0 && (lineContent[col] === " " || lineContent[col] === "\t")) {
            col--;
          }
          const removeStartCol = col + 1;
          return [
            TextEdit.replace(
              Range.create(descRange.startLine, removeStartCol, descRange.endLine, descRange.endCol),
              "",
            ),
          ];
        }
        return [
          TextEdit.replace(
            Range.create(descRange.startLine, descRange.startCol, descRange.endLine, descRange.endCol),
            `"${escapedDescription}"`,
          ),
        ];
      }
    }
  }

  // Scanner-backed resolution (handles newly inserted description, `if <cond>`, multi-line modifiers, or syntax errors)
  const layout = scanModelicaClassLayout(docText, classInstance?.name);
  const scannedComp = layout?.components.find((c) => modelicaIdentMatches(c.name, componentName));
  if (layout && scannedComp) {
    if (scannedComp.descriptionStartOffset !== null && scannedComp.descriptionEndOffset !== null) {
      if (newDescription === "") {
        let delStart = scannedComp.descriptionStartOffset;
        while (
          delStart > scannedComp.identEndOffset &&
          (docText[delStart - 1] === " " || docText[delStart - 1] === "\t")
        ) {
          delStart--;
        }
        return [
          TextEdit.del(
            Range.create(
              offsetToPosition(layout.lineStarts, delStart),
              offsetToPosition(layout.lineStarts, scannedComp.descriptionEndOffset),
            ),
          ),
        ];
      }
      return [
        TextEdit.replace(
          Range.create(
            offsetToPosition(layout.lineStarts, scannedComp.descriptionStartOffset),
            offsetToPosition(layout.lineStarts, scannedComp.descriptionEndOffset),
          ),
          `"${escapedDescription}"`,
        ),
      ];
    }
    if (newDescription === "") return [];
    const insertOff =
      scannedComp.conditionEndOffset ??
      scannedComp.modEndOffset ??
      scannedComp.subscriptsEndOffset ??
      scannedComp.identEndOffset;
    return [TextEdit.insert(offsetToPosition(layout.lineStarts, insertOff), ` "${escapedDescription}"`)];
  }

  // Fallback for synthetic mock AST nodes without class wrapper
  if (component && newDescription !== "") {
    const abstractNode = getAstNodeFromInstance(component);
    const declNode = getDeclarationNode(abstractNode);
    const condNode = (abstractNode?.children ?? []).find(
      (c) => Cst.ConditionAttribute.is(asSyntaxNode(c)) || c.type === "condition_attribute",
    );
    const modificationNode = getModificationNode(declNode ?? abstractNode);
    const subscriptsNode = getSubscriptsNode(declNode ?? abstractNode);
    const identNode = getDeclarationIdentNode(declNode ?? abstractNode);
    const condRange = getNodeRange(condNode);
    const modRange = getNodeRange(modificationNode);
    const subRange = getNodeRange(subscriptsNode);
    const idRange = getNodeRange(identNode);
    const pos = condRange
      ? { row: condRange.endLine, column: condRange.endCol }
      : modRange
        ? { row: modRange.endLine, column: modRange.endCol }
        : subRange
          ? { row: subRange.endLine, column: subRange.endCol }
          : idRange
            ? { row: idRange.endLine, column: idRange.endCol }
            : null;
    if (pos) {
      return [TextEdit.insert({ line: pos.row, character: pos.column }, ` "${escapedDescription}"`)];
    }
  }
  return [];
}
