// SPDX-License-Identifier: AGPL-3.0-or-later

import { CstUnparser } from "@modelscript/dsl";
import { Position, Range, TextEdit } from "vscode-languageserver-types";
import { Cst } from "../../../src-gen/bindings.js";
import { containsWholeWordOutsideStrings, isAsciiWhitespaceCode } from "../../flattener/expressions/index.js";
import { findBalancedClose, offsetToPosition, scanModelicaClassLayout } from "../scanner.js";
import type { ModelicaClassInstance } from "../types.js";
import {
  asSyntaxNode,
  asUnparserNode,
  getAstNodeFromInstance,
  getDeclarationIdentNode,
  getDeclarationNode,
  getModificationNode,
  getNodeRange,
  getSubscriptsNode,
  type EditableSyntaxNode,
} from "./cst-helpers.js";
import {
  endsWithModelicaLineComment,
  getTextInRange,
  modelicaIdentMatches,
  stripModelicaIdentQuotes,
  stripWhitespaceAroundDots,
} from "./identifiers-and-text.js";

function matchesModificationArgHead(headSlice: string, paramName: string): boolean {
  let pos = 0;
  const len = headSlice.length;
  while (pos < len) {
    while (pos < len && isAsciiWhitespaceCode(headSlice.charCodeAt(pos))) pos++;
    if (
      headSlice.startsWith("each", pos) &&
      (pos + 4 === len || isAsciiWhitespaceCode(headSlice.charCodeAt(pos + 4)))
    ) {
      pos += 4;
      continue;
    }
    if (
      headSlice.startsWith("final", pos) &&
      (pos + 5 === len || isAsciiWhitespaceCode(headSlice.charCodeAt(pos + 5)))
    ) {
      pos += 5;
      continue;
    }
    break;
  }
  if (!headSlice.startsWith(paramName, pos)) return false;
  const end = pos + paramName.length;
  if (end === len) return true;
  const ch = headSlice[end]!;
  return isAsciiWhitespaceCode(headSlice.charCodeAt(end)) || ch === "=" || ch === "(" || ch === "[";
}

interface MatchedArgumentNodes {
  argumentNode: EditableSyntaxNode;
  elementModNode: EditableSyntaxNode;
  valueModNode: EditableSyntaxNode | null | undefined;
  ownerContainer: EditableSyntaxNode;
  matchedName: string;
}

function findArgumentByName(
  classModOrArgList: EditableSyntaxNode | null | undefined,
  name: string,
): MatchedArgumentNodes | null {
  if (!classModOrArgList) return null;
  const findArgs = (node: EditableSyntaxNode | null | undefined): EditableSyntaxNode[] => {
    const results: EditableSyntaxNode[] = [];
    if (!node) return results;
    if (Cst.Argument.is(asSyntaxNode(node))) {
      results.push(node);
      return results;
    }
    for (const ch of node.children || []) {
      results.push(...findArgs(ch));
    }
    return results;
  };

  const args = findArgs(classModOrArgList);
  for (const arg of args) {
    const findElemMod = (n: EditableSyntaxNode | null | undefined): EditableSyntaxNode | null => {
      if (!n) return null;
      if (Cst.ElementModification.is(asSyntaxNode(n))) return n;
      for (const ch of n.children || []) {
        const found = findElemMod(ch);
        if (found) return found;
      }
      return null;
    };
    const elemMod = findElemMod(arg);
    if (!elemMod) continue;

    const findName = (n: EditableSyntaxNode | null | undefined): EditableSyntaxNode | null => {
      if (!n) return null;
      if (Cst.Name.is(asSyntaxNode(n)) || n.type === "name") return n;
      if (Cst.Identifier.is(asSyntaxNode(n))) return n;
      for (const ch of n.children || []) {
        if (Cst.Modification.is(asSyntaxNode(ch)) || Cst.ClassModification.is(asSyntaxNode(ch))) continue;
        const found = findName(ch);
        if (found) return found;
      }
      return null;
    };
    const nameNode =
      (Cst.ElementModification.is(asSyntaxNode(elemMod))
        ? Cst.ElementModification.name(asSyntaxNode(elemMod))
        : null) ?? findName(elemMod);
    const argName = nameNode?.text ? stripWhitespaceAroundDots(nameNode.text.trim()) : "";
    if (!argName) continue;

    const valueModNode =
      (Cst.ElementModification.is(asSyntaxNode(elemMod))
        ? Cst.ElementModification.modification(asSyntaxNode(elemMod))
        : null) ??
      (elemMod.children || []).find(
        (c) => Cst.Modification.is(asSyntaxNode(c)) || Cst.ClassModification.is(asSyntaxNode(c)),
      );

    if (argName === name) {
      return {
        argumentNode: arg,
        elementModNode: elemMod,
        valueModNode,
        ownerContainer: classModOrArgList,
        matchedName: argName,
      };
    }

    if (name.startsWith(`${argName}.`) && valueModNode) {
      const rest = name.slice(argName.length + 1);
      const nestedCm =
        (Cst.ClassModification.is(asSyntaxNode(valueModNode)) ? valueModNode : null) ??
        valueModNode.children?.find(
          (c) => Cst.ClassModification.is(asSyntaxNode(c)) || c.type === "class_modification",
        );
      if (nestedCm) {
        const nestedArgList = nestedCm.children?.find((c) => Cst.ArgumentList.is(asSyntaxNode(c))) ?? nestedCm;
        const nestedMatch = findArgumentByName(nestedArgList, rest);
        if (nestedMatch) return nestedMatch;
      }
    }
  }

  return null;
}

function findNestedModificationContainer(
  classModOrArgList: EditableSyntaxNode | null | undefined,
  name: string,
): { containerNode: EditableSyntaxNode; leafName: string } | null {
  if (!classModOrArgList || !name.includes(".")) return null;
  for (const arg of getAllArgumentNodes(classModOrArgList)) {
    const elemMod =
      (arg.children || []).find((c) => Cst.ElementModification.is(asSyntaxNode(c))) ??
      (Cst.ElementModification.is(asSyntaxNode(arg)) ? arg : null);
    if (!elemMod) continue;
    const nameNode =
      (Cst.ElementModification.is(asSyntaxNode(elemMod))
        ? Cst.ElementModification.name(asSyntaxNode(elemMod))
        : null) ??
      (elemMod.children || []).find((c) => Cst.Name.is(asSyntaxNode(c)) || Cst.Identifier.is(asSyntaxNode(c)));
    const argName = nameNode?.text ? stripWhitespaceAroundDots(nameNode.text.trim()) : "";
    if (!argName || !name.startsWith(`${argName}.`)) continue;
    const rest = name.slice(argName.length + 1);
    const valueModNode =
      (Cst.ElementModification.is(asSyntaxNode(elemMod))
        ? Cst.ElementModification.modification(asSyntaxNode(elemMod))
        : null) ??
      (elemMod.children || []).find(
        (c) => Cst.Modification.is(asSyntaxNode(c)) || Cst.ClassModification.is(asSyntaxNode(c)),
      );
    const nestedCm =
      (Cst.ClassModification.is(asSyntaxNode(valueModNode)) ? valueModNode : null) ??
      valueModNode?.children?.find((c) => Cst.ClassModification.is(asSyntaxNode(c)) || c.type === "class_modification");
    if (nestedCm) {
      const nestedArgList = nestedCm.children?.find((c) => Cst.ArgumentList.is(asSyntaxNode(c))) ?? nestedCm;
      return findNestedModificationContainer(nestedArgList, rest) ?? { containerNode: nestedArgList, leafName: rest };
    }
  }
  return null;
}

function getAllArgumentNodes(classModOrArgList: EditableSyntaxNode | null | undefined): EditableSyntaxNode[] {
  if (!classModOrArgList) return [];
  const results: EditableSyntaxNode[] = [];
  const walk = (node: EditableSyntaxNode | null | undefined) => {
    if (!node) return;
    if (Cst.Argument.is(asSyntaxNode(node))) {
      results.push(node);
      return;
    }
    for (const ch of node.children || []) {
      walk(ch);
    }
  };
  walk(classModOrArgList);
  return results;
}

function splitTopLevelModificationSegments(
  docText: string,
  maskedText: string,
  startOffset: number,
  endOffset: number,
): Array<{ rawStart: number; rawEnd: number; trimmedStart: number; trimmedEnd: number }> {
  const segments: Array<{ rawStart: number; rawEnd: number; trimmedStart: number; trimmedEnd: number }> = [];
  let segStart = startOffset;
  let depth = 0;

  const pushSeg = (s: number, e: number) => {
    let ts = s;
    let te = e;
    while (ts < te && docText[ts]! <= " ") ts++;
    while (te > ts && docText[te - 1]! <= " ") te--;
    if (ts < te) {
      segments.push({ rawStart: s, rawEnd: e, trimmedStart: ts, trimmedEnd: te });
    }
  };

  for (let i = startOffset; i < endOffset; i++) {
    const ch = maskedText[i];
    if (ch === "(" || ch === "{" || ch === "[") depth++;
    else if (ch === ")" || ch === "}" || ch === "]") {
      if (depth > 0) depth--;
    } else if (ch === "," && depth === 0) {
      pushSeg(segStart, i);
      segStart = i + 1;
    }
  }
  pushSeg(segStart, endOffset);
  return segments;
}

function patchScannedModificationArgs(
  docText: string,
  maskedText: string,
  lineStarts: number[],
  openParenOffset: number,
  closeParenOffset: number,
  _modEndOffset: number | null,
  parameterName: string,
  rawNewValue: string,
): TextEdit[] {
  const newValue = rawNewValue.trim();
  const shouldRemove = newValue === "";
  const innerStart = openParenOffset + 1;
  const innerEnd = closeParenOffset;
  const segments = splitTopLevelModificationSegments(docText, maskedText, innerStart, innerEnd);
  const argIndex = segments.findIndex((seg) =>
    matchesModificationArgHead(maskedText.slice(seg.trimmedStart, seg.trimmedEnd), parameterName),
  );

  if (argIndex !== -1) {
    const seg = segments[argIndex]!;
    if (shouldRemove) {
      if (segments.length <= 1) {
        // Remove ONLY `( ... )` (`[openParenOffset, closeParenOffset + 1)`), preserving any trailing `= expr` binding!
        const startPos = offsetToPosition(lineStarts, openParenOffset);
        const endPos = offsetToPosition(lineStarts, closeParenOffset + 1);
        return [TextEdit.replace(Range.create(startPos, endPos), "")];
      }
      if (argIndex < segments.length - 1) {
        const nextSeg = segments[argIndex + 1]!;
        const startPos = offsetToPosition(lineStarts, seg.trimmedStart);
        const endPos = offsetToPosition(lineStarts, nextSeg.trimmedStart);
        return [TextEdit.replace(Range.create(startPos, endPos), "")];
      }
      const prevSeg = segments[argIndex - 1]!;
      const startPos = offsetToPosition(lineStarts, prevSeg.trimmedEnd);
      const endPos = offsetToPosition(lineStarts, seg.trimmedEnd);
      return [TextEdit.replace(Range.create(startPos, endPos), "")];
    }

    // Find top-level `=` inside this argument segment (after any nested `(...)`)
    let depth = 0;
    let eqOffset = -1;
    for (let i = seg.trimmedStart; i < seg.trimmedEnd; i++) {
      const ch = maskedText[i];
      if (ch === "(" || ch === "{" || ch === "[") depth++;
      else if (ch === ")" || ch === "}" || ch === "]") {
        if (depth > 0) depth--;
      } else if (ch === "=" && depth === 0 && maskedText[i + 1] !== "=" && maskedText[i - 1] !== ":") {
        eqOffset = i;
        break;
      }
    }

    if (eqOffset !== -1) {
      const afterEq = docText.slice(eqOffset + 1, seg.trimmedEnd);
      const hasSpace = afterEq.length > 0 && isAsciiWhitespaceCode(afterEq.charCodeAt(0));
      const startPos = offsetToPosition(lineStarts, eqOffset);
      const endPos = offsetToPosition(lineStarts, seg.trimmedEnd);
      return [TextEdit.replace(Range.create(startPos, endPos), `${hasSpace ? "= " : "="}${newValue}`)];
    }

    // Segment has no top-level `=` (e.g. `each Real x` or `v(start=0)`): append binding cleanly without wiping prefixes or nested attributes
    const endPos = offsetToPosition(lineStarts, seg.trimmedEnd);
    return [TextEdit.insert(endPos, ` = ${newValue}`)];
  }

  // If dotted path (e.g. `v.start`) wasn't flat, recurse into matching prefix's nested `(...)` (e.g. `v(fixed=true)`)
  const dotIdx = parameterName.indexOf(".");
  if (dotIdx !== -1) {
    const head = parameterName.slice(0, dotIdx);
    const tail = parameterName.slice(dotIdx + 1);
    const headIdx = segments.findIndex((seg) =>
      matchesModificationArgHead(maskedText.slice(seg.trimmedStart, seg.trimmedEnd), head),
    );
    if (headIdx !== -1) {
      const headSeg = segments[headIdx]!;
      let nestedOpen = -1;
      for (let i = headSeg.trimmedStart; i < headSeg.trimmedEnd; i++) {
        if (maskedText[i] === "(") {
          nestedOpen = i;
          break;
        }
      }
      if (nestedOpen !== -1) {
        const nestedClose = findBalancedClose(maskedText, nestedOpen, headSeg.trimmedEnd + 1);
        if (nestedClose !== -1) {
          return patchScannedModificationArgs(
            docText,
            maskedText,
            lineStarts,
            nestedOpen,
            nestedClose,
            null,
            tail,
            newValue,
          );
        }
      }
    }
  }

  if (shouldRemove) return [];
  const closePos = offsetToPosition(lineStarts, innerEnd);
  const rawInner = docText.slice(innerStart, innerEnd);
  const lineBreakPrefix = endsWithModelicaLineComment(rawInner) ? "\n" : "";
  const hasArgs = segments.length > 0;
  return [TextEdit.insert(closePos, `${lineBreakPrefix}${hasArgs ? ", " : ""}${parameterName} = ${newValue}`)];
}

function computeScannedParameterEdit(
  docText: string,
  classInstance: ModelicaClassInstance,
  componentName: string,
  parameterName: string,
  rawNewValue: string,
): TextEdit[] {
  const newValue = rawNewValue.trim();
  const astNode = getAstNodeFromInstance(classInstance);
  const classRange = getNodeRange(astNode);
  const layout = scanModelicaClassLayout(docText, classInstance?.name, classRange?.startLine);
  if (!layout) return [];

  const scannedComp = layout.components.find((c) => modelicaIdentMatches(c.name, componentName));
  if (!scannedComp) return [];

  const shouldRemove = newValue === "";
  const { lineStarts, maskedText } = layout;

  if (scannedComp.modOpenParenOffset !== null && scannedComp.modCloseParenOffset !== null) {
    return patchScannedModificationArgs(
      docText,
      maskedText,
      lineStarts,
      scannedComp.modOpenParenOffset,
      scannedComp.modCloseParenOffset,
      scannedComp.modEndOffset,
      parameterName,
      newValue,
    );
  }

  if (shouldRemove) return [];
  const insertOffset = scannedComp.subscriptsEndOffset ?? scannedComp.identEndOffset;
  const insertPos = offsetToPosition(lineStarts, insertOffset);
  return [TextEdit.insert(insertPos, `(${parameterName}=${newValue})`)];
}

export function computeParameterEdit(
  classInstance: ModelicaClassInstance,
  componentName: string,
  parameterName: string,
  rawNewValue: string,
  docText?: string,
): TextEdit[] {
  const newValue = rawNewValue.trim();
  const docLines = docText !== undefined ? docText.split("\n") : null;
  const component = Array.from(classInstance?.components ?? []).find((c) =>
    modelicaIdentMatches(c.name, componentName),
  );
  if (!component) {
    return docText !== undefined
      ? computeScannedParameterEdit(docText, classInstance, componentName, parameterName, newValue)
      : [];
  }

  const abstractNode = getAstNodeFromInstance(component);
  if (!abstractNode) {
    return docText !== undefined
      ? computeScannedParameterEdit(docText, classInstance, componentName, parameterName, newValue)
      : [];
  }

  const declNode = getDeclarationNode(abstractNode, componentName) ?? abstractNode;

  // When docText is provided, verify the component CST node still aligns with docText
  if (docLines) {
    const declRange = getNodeRange(declNode);
    if (declRange) {
      const actualSlice = getTextInRange(
        docLines,
        declRange.startLine,
        declRange.startCol,
        declRange.endLine,
        declRange.endCol,
      );
      if (
        !containsWholeWordOutsideStrings(actualSlice, stripModelicaIdentQuotes(componentName)) &&
        !actualSlice.includes(componentName)
      ) {
        return computeScannedParameterEdit(docText!, classInstance, componentName, parameterName, newValue);
      }
    }
  }

  const shouldRemove = newValue === "";

  // 1. Check for real CST structure (nodes with children / startPosition)
  const modNode = getModificationNode(declNode);
  const classModNode = modNode
    ? (modNode.children?.find((c) => Cst.ClassModification.is(asSyntaxNode(c))) ??
      (Cst.ClassModification.is(asSyntaxNode(modNode)) ? modNode : null))
    : null;

  if (classModNode && classModNode.children && classModNode.children.length > 0) {
    const argListNode = classModNode.children?.find((c) => Cst.ArgumentList.is(asSyntaxNode(c)));
    const containerNode = argListNode ?? classModNode;
    const existingArg = findArgumentByName(containerNode, parameterName);

    if (existingArg) {
      const targetContainer = existingArg.ownerContainer ?? containerNode;
      if (shouldRemove) {
        const allArgs = getAllArgumentNodes(targetContainer);
        if (allArgs.length <= 1) {
          // Sole argument in its class modification: remove ONLY `classModNode` `( ... )` (preserving any `= expr` on `modNode`!)
          const target = targetContainer === containerNode ? classModNode : (targetContainer.parent ?? targetContainer);
          const patchRes = CstUnparser.patchAndUnparse({
            target: asUnparserNode(target),
            replaceText: "",
          });
          return [
            TextEdit.replace(
              Range.create(
                patchRes.edit.range.start.line,
                patchRes.edit.range.start.character,
                patchRes.edit.range.end.line,
                patchRes.edit.range.end.character,
              ),
              patchRes.edit.newText,
            ),
          ];
        }

        // Multiple arguments: delete this argument from its argument_list
        const patchRes = CstUnparser.patchAndUnparse({
          target: asUnparserNode(targetContainer),
          deleteChildren: [asUnparserNode(existingArg.argumentNode)],
        });
        return [
          TextEdit.replace(
            Range.create(
              patchRes.edit.range.start.line,
              patchRes.edit.range.start.character,
              patchRes.edit.range.end.line,
              patchRes.edit.range.end.character,
            ),
            patchRes.edit.newText,
          ),
        ];
      }

      // Update existing argument value while preserving nested ClassModification (`R(unit="Ohm") = 10` or `v(start=0)`)
      if (existingArg.valueModNode) {
        const vm = existingArg.valueModNode;
        const nestedCm =
          (Cst.ClassModification.is(asSyntaxNode(vm)) || vm.type === "class_modification" ? vm : null) ??
          vm.children?.find((c) => Cst.ClassModification.is(asSyntaxNode(c)) || c.type === "class_modification");
        if (nestedCm) {
          const vmRange = getNodeRange(vm);
          const cmRange = getNodeRange(nestedCm);
          if (vmRange && cmRange) {
            const afterCmText = docLines
              ? getTextInRange(docLines, cmRange.endLine, cmRange.endCol, vmRange.endLine, vmRange.endCol)
              : "";
            const eqIdx = afterCmText.indexOf("=");
            if (
              eqIdx !== -1 ||
              (typeof vm.text === "string" && vm.text.indexOf("=", nestedCm.text?.length ?? 0) !== -1)
            ) {
              const afterEq = eqIdx !== -1 ? afterCmText.slice(eqIdx + 1) : "";
              const hasSpaceAfterEq = afterEq.length > 0 && isAsciiWhitespaceCode(afterEq.charCodeAt(0));
              return [
                TextEdit.replace(
                  Range.create(cmRange.endLine, cmRange.endCol, vmRange.endLine, vmRange.endCol),
                  hasSpaceAfterEq ? ` = ${newValue}` : `=${newValue}`,
                ),
              ];
            }
            return [TextEdit.insert(Position.create(cmRange.endLine, cmRange.endCol), ` = ${newValue}`)];
          }
        }

        const modStr = vm.text || "";
        const hasSpaceAfterEq =
          modStr.startsWith("=") && modStr.length > 1 && isAsciiWhitespaceCode(modStr.charCodeAt(1));
        const newModText = hasSpaceAfterEq ? `= ${newValue}` : `=${newValue}`;
        const patchRes = CstUnparser.patchAndUnparse({
          target: asUnparserNode(vm),
          replaceText: newModText,
        });
        return [
          TextEdit.replace(
            Range.create(
              patchRes.edit.range.start.line,
              patchRes.edit.range.start.character,
              patchRes.edit.range.end.line,
              patchRes.edit.range.end.character,
            ),
            patchRes.edit.newText,
          ),
        ];
      } else {
        const emRange = getNodeRange(existingArg.elementModNode);
        if (emRange) {
          return [TextEdit.insert(Position.create(emRange.endLine, emRange.endCol), ` = ${newValue}`)];
        }
        const patchRes = CstUnparser.patchAndUnparse({
          target: asUnparserNode(existingArg.elementModNode),
          replaceText: `${existingArg.matchedName || parameterName} = ${newValue}`,
        });
        return [
          TextEdit.replace(
            Range.create(
              patchRes.edit.range.start.line,
              patchRes.edit.range.start.character,
              patchRes.edit.range.end.line,
              patchRes.edit.range.end.character,
            ),
            patchRes.edit.newText,
          ),
        ];
      }
    } else {
      // Argument not found — if dotted path has an existing parent container (e.g. `v(fixed=true)` for `v.start`), insert there
      if (shouldRemove) return [];
      const nestedTarget = findNestedModificationContainer(containerNode, parameterName);
      const insertContainer = nestedTarget ? nestedTarget.containerNode : containerNode;
      const insertName = nestedTarget ? nestedTarget.leafName : parameterName;
      const patchRes = CstUnparser.patchAndUnparse({
        target: asUnparserNode(insertContainer),
        insertChildren: [
          {
            content: `${insertName} = ${newValue}`,
            position: "end",
            separator: ", ",
          },
        ],
      });
      return [
        TextEdit.replace(
          Range.create(
            patchRes.edit.range.start.line,
            patchRes.edit.range.start.character,
            patchRes.edit.range.end.line,
            patchRes.edit.range.end.character,
          ),
          patchRes.edit.newText,
        ),
      ];
    }
  }

  // 2. No CST ClassModification was inspected (e.g. lightweight fallback node without CST children):
  //    consult the balanced scanner before assuming there is no modification to update or remove!
  if (docText !== undefined) {
    const scannedEdits = computeScannedParameterEdit(docText, classInstance, componentName, parameterName, newValue);
    if (scannedEdits.length > 0 || shouldRemove) {
      return scannedEdits;
    }
  }

  // 3. No existing modification — insert after identifier / subscripts
  if (shouldRemove) return [];
  const identNode = getDeclarationIdentNode(declNode);
  const subscriptsNode = getSubscriptsNode(declNode);
  let pos: { row: number; column: number } | null = null;
  const subRange = getNodeRange(subscriptsNode);
  const idRange = getNodeRange(identNode);
  if (subRange) {
    pos = { row: subRange.endLine, column: subRange.endCol };
  } else if (idRange) {
    pos = { row: idRange.endLine, column: idRange.endCol };
  }

  if (pos) {
    return [TextEdit.insert({ line: pos.row, character: pos.column }, `(${parameterName}=${newValue})`)];
  }

  return [];
}
