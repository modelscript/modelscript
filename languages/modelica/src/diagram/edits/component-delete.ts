// SPDX-License-Identifier: AGPL-3.0-or-later

import { CstUnparser } from "@modelscript/dsl";
import { Range, TextEdit } from "vscode-languageserver-types";
import { Cst, type SyntaxNode } from "../../../src-gen/bindings.js";
import {
  computeLineStarts,
  maskModelicaCommentsAndStrings,
  offsetToPosition,
  scanModelicaClassLayout,
  type ScannedComponentDecl,
} from "../scanner.js";
import type { ModelicaClassInstance } from "../types.js";
import { getConnectEndpoints } from "./connect-and-edge-edits.js";
import {
  asSyntaxNode,
  asUnparserNode,
  expandConnectStatementRange,
  getAstNodeFromInstance,
  getConnectEquationStatementNode,
  getConnectEquationsList,
  getDeclarationIdentNode,
  getNodeRange,
  type EditableSyntaxNode,
} from "./cst-helpers.js";
import {
  connectEndpointReferencesComponent,
  deduplicateAndSort,
  makeDeleteRange,
  modelicaIdentMatches,
  stripModelicaIdentQuotes,
} from "./identifiers-and-text.js";
import { hasCstNodeSyntaxError, resolveModelicaCstRoot } from "./syntax-validation.js";

function consumeTrailingSemicolonOffset(docText: string, afterNodeOffset: number): number {
  let pos = afterNodeOffset;
  const len = docText.length;
  while (pos < len) {
    const ch = docText[pos]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      pos++;
      continue;
    }
    if (ch === "/" && docText[pos + 1] === "*") {
      const closeIdx = docText.indexOf("*/", pos + 2);
      if (closeIdx === -1) break;
      pos = closeIdx + 2;
      continue;
    }
    if (ch === "/" && docText[pos + 1] === "/") {
      const nl = docText.indexOf("\n", pos + 2);
      if (nl === -1) break;
      pos = nl + 1;
      continue;
    }
    break;
  }
  if (pos < len && docText[pos] === ";") {
    return pos + 1;
  }
  return afterNodeOffset;
}

function makeOffsetStatementDeleteEdit(
  docText: string,
  maskedText: string,
  lines: string[],
  lineStarts: number[],
  startOffset: number,
  endOffsetWithOptionalSemi: number,
): TextEdit {
  const fullEnd =
    endOffsetWithOptionalSemi > startOffset && docText[endOffsetWithOptionalSemi - 1] === ";"
      ? endOffsetWithOptionalSemi
      : consumeTrailingSemicolonOffset(docText, endOffsetWithOptionalSemi);
  const sPos = offsetToPosition(lineStarts, startOffset);
  const ePos = offsetToPosition(lineStarts, fullEnd);

  const lineStartOff = lineStarts[sPos.line] ?? 0;
  const beforeMasked = maskedText.slice(lineStartOff, startOffset).trim();

  const endLineNextStart = ePos.line + 1 < lineStarts.length ? lineStarts[ePos.line + 1]! : docText.length;
  const endLineEndNoEol =
    endLineNextStart > 0 && docText[endLineNextStart - 1] === "\n"
      ? docText[endLineNextStart - 2] === "\r"
        ? endLineNextStart - 2
        : endLineNextStart - 1
      : endLineNextStart;
  const afterMasked = maskedText.slice(fullEnd, endLineEndNoEol).trim();
  const afterRaw = docText.slice(fullEnd, endLineEndNoEol);
  // Guard against slicing a multi-line `/* ...` block comment that opens after `;` on `ePos.line` and closes on a later line
  const opensUnclosedBlockCommentOnEndLine =
    afterRaw.includes("/*") && afterRaw.lastIndexOf("/*") > afterRaw.lastIndexOf("*/");

  if (beforeMasked === "" && afterMasked === "" && !opensUnclosedBlockCommentOnEndLine) {
    if (ePos.line + 1 < lines.length) {
      return TextEdit.del(Range.create(sPos.line, 0, ePos.line + 1, 0));
    }
    return TextEdit.del(Range.create(sPos.line, 0, ePos.line, lines[ePos.line]?.length ?? 0));
  }

  // Shared line (e.g. `model M Resistor R1; end M;` or `if useR then connect(R1.p, G.p); end if;`):
  // also consume trailing horizontal spaces if followed by another token on the same line
  let adjustedEnd = fullEnd;
  if (afterMasked !== "") {
    while (adjustedEnd < endLineEndNoEol && (docText[adjustedEnd] === " " || docText[adjustedEnd] === "\t")) {
      adjustedEnd++;
    }
  }
  return TextEdit.del(Range.create(sPos, offsetToPosition(lineStarts, adjustedEnd)));
}

function buildClauseDeclaratorDeleteEdits(
  docText: string,
  maskedText: string,
  lines: string[],
  lineStarts: number[],
  clauseStartOffset: number,
  clauseEndOffset: number,
  declItems: ReadonlyArray<{ name: string; identStart: number; declEnd: number }>,
  normalizedTargets: ReadonlySet<string>,
): TextEdit[] {
  if (declItems.length === 0) return [];
  const matchedIndices: number[] = [];
  for (let i = 0; i < declItems.length; i++) {
    if (normalizedTargets.has(stripModelicaIdentQuotes(declItems[i]!.name))) {
      matchedIndices.push(i);
    }
  }
  if (matchedIndices.length === 0) return [];

  // All declarators in this clause are being deleted -> delete the entire component clause + `;`!
  if (matchedIndices.length === declItems.length) {
    return [makeOffsetStatementDeleteEdit(docText, maskedText, lines, lineStarts, clauseStartOffset, clauseEndOffset)];
  }

  // Partial deletion in a multi-declarator clause (`Resistor R1, R2, R3;`):
  // Coalesce contiguous runs of deleted declarators `[l, r]` so adjacent deletions never produce overlapping comma edits.
  const out: TextEdit[] = [];
  let mIdx = 0;
  while (mIdx < matchedIndices.length) {
    const l = matchedIndices[mIdx]!;
    let r = l;
    while (mIdx + 1 < matchedIndices.length && matchedIndices[mIdx + 1] === r + 1) {
      mIdx++;
      r = matchedIndices[mIdx]!;
    }
    mIdx++;

    let delStart: number;
    let delEnd: number;
    if (r < declItems.length - 1) {
      // Surviving declarator immediately follows at `r + 1`: delete `[start(d_l), start(d_{r+1}))` (includes trailing `, `)
      delStart = declItems[l]!.identStart;
      delEnd = declItems[r + 1]!.identStart;
    } else {
      // Run reaches the last declarator (`l > 0` guaranteed since not all declarators are deleted):
      // delete `[end(d_{l-1}), end(d_r))` (includes leading `, `, preserves trailing `constrainedby ...` and `;`)
      delStart = declItems[l - 1]!.declEnd;
      delEnd = declItems[r]!.declEnd;
    }
    out.push(TextEdit.del(Range.create(offsetToPosition(lineStarts, delStart), offsetToPosition(lineStarts, delEnd))));
  }
  return out;
}

function findTargetCstComposition(root: SyntaxNode, targetClassName?: string): SyntaxNode | null {
  interface ClassCand {
    name: string;
    compositeName: string;
    composition: SyntaxNode;
    startIndex: number;
  }
  const cands: ClassCand[] = [];

  const visit = (node: SyntaxNode, parentComposite: string) => {
    if (Cst.ClassDefinition.is(node) || Cst.LongClassSpecifier.is(node)) {
      const spec = Cst.ClassDefinition.is(node) ? Cst.ClassDefinition.classSpecifier(node) : node;
      const longSpec =
        spec && Cst.LongClassSpecifier.is(spec)
          ? spec
          : (spec?.children?.find((c) => Cst.LongClassSpecifier.is(c)) ?? null);
      if (longSpec) {
        const rawName =
          Cst.LongClassSpecifier.name(longSpec)?.text?.trim() ??
          Cst.LongClassSpecifier.endName(longSpec)?.text?.trim() ??
          "";
        const comp =
          Cst.LongClassSpecifier.composition(longSpec) ?? longSpec.children.find((c) => Cst.Composition.is(c)) ?? null;
        const compositeName = parentComposite && rawName ? `${parentComposite}.${rawName}` : rawName;
        if (comp) {
          cands.push({ name: rawName, compositeName, composition: comp, startIndex: node.startIndex });
          for (const ch of comp.children) {
            visit(ch, compositeName);
          }
          return;
        }
      }
    }
    for (const ch of node.children) {
      visit(ch, parentComposite);
    }
  };

  visit(root, "");
  if (cands.length === 0) return null;

  if (targetClassName) {
    const simpleTarget = targetClassName.split(".").pop()!;
    const unquotedSimple = stripModelicaIdentQuotes(simpleTarget);
    const matched =
      cands.find((c) => c.compositeName === targetClassName) ??
      cands.find((c) => c.compositeName.endsWith(`.${targetClassName}`)) ??
      cands.find((c) => c.name === targetClassName) ??
      cands.find((c) => c.name === simpleTarget) ??
      cands.find((c) => stripModelicaIdentQuotes(c.name) === unquotedSimple);
    if (matched) return matched.composition;
  }

  return cands.reduce((best, cur) => (cur.startIndex < best.startIndex ? cur : best)).composition;
}

export function computeComponentsDelete(
  docText: string,
  classInstance: ModelicaClassInstance,
  names: string[],
  explicitCstRoot?: SyntaxNode | null,
): TextEdit[] {
  const normalizedTargetNames = new Set(names.map(stripModelicaIdentQuotes).filter((n) => n.length > 0));
  if (normalizedTargetNames.size === 0) return [];

  const lines = docText.split("\n");
  const lineStarts = computeLineStarts(docText);
  const maskedText = maskModelicaCommentsAndStrings(docText);
  const edits: TextEdit[] = [];

  const handledComponentKeys = new Set<string>();
  const handledClauseStarts = new Set<number>();
  const deletedConnectStarts = new Set<number>();
  let needsScannerElementFallback = false;
  let needsScannerConnectFallback = false;

  // 1. Primary CST-backed deletion on healthy subtrees of the target class `Composition`
  const cstRoot = resolveModelicaCstRoot(docText, explicitCstRoot, classInstance);
  const composition = cstRoot ? findTargetCstComposition(cstRoot, classInstance?.name) : null;

  if (composition) {
    if (hasCstNodeSyntaxError(composition)) {
      needsScannerElementFallback = true;
      needsScannerConnectFallback = true;
    }

    const inspectElementNode = (el: SyntaxNode) => {
      if (hasCstNodeSyntaxError(el)) {
        needsScannerElementFallback = true;
        return;
      }
      // Skip nested class definitions cleanly
      if (Cst.Element.classDefinition(el) || el.children.some((c) => Cst.ClassDefinition.is(c))) {
        return;
      }
      const compClause = Cst.Element.componentClause(el) ?? el.children.find((c) => Cst.ComponentClause.is(c)) ?? null;
      if (!compClause) return;
      if (hasCstNodeSyntaxError(compClause)) {
        needsScannerElementFallback = true;
        return;
      }

      const compList = Cst.ComponentClause.componentList(compClause);
      const rawCompDecls = compList
        ? Cst.ComponentList.componentDeclarationList(compList)
        : Cst.ComponentClause.componentDeclarationList(compClause);
      const compDecls =
        rawCompDecls.length > 0 ? rawCompDecls : compClause.children.filter((c) => Cst.ComponentDeclaration.is(c));
      if (compDecls.length === 0) return;

      const declItems: Array<{ name: string; identStart: number; declEnd: number }> = [];
      for (const cd of compDecls) {
        if (hasCstNodeSyntaxError(cd)) {
          needsScannerElementFallback = true;
          return;
        }
        const decl = Cst.ComponentDeclaration.declaration(cd) ?? cd.children.find((c) => Cst.Declaration.is(c)) ?? null;
        const identNode = decl
          ? (Cst.Declaration.name(decl) ?? decl.children.find((c) => Cst.Identifier.is(c)) ?? null)
          : null;
        const rawIdent = identNode?.text?.trim() ?? "";
        if (!rawIdent) {
          needsScannerElementFallback = true;
          return;
        }
        declItems.push({
          name: rawIdent,
          identStart: cd.startIndex,
          declEnd: cd.endIndex,
        });
      }

      const clauseEdits = buildClauseDeclaratorDeleteEdits(
        docText,
        maskedText,
        lines,
        lineStarts,
        el.startIndex,
        el.endIndex,
        declItems,
        normalizedTargetNames,
      );
      if (clauseEdits.length > 0) {
        edits.push(...clauseEdits);
        handledClauseStarts.add(el.startIndex);
        for (const d of declItems) {
          const key = stripModelicaIdentQuotes(d.name);
          if (normalizedTargetNames.has(key)) {
            handledComponentKeys.add(key);
          }
        }
      }
    };

    const walkEquationNode = (node: SyntaxNode) => {
      if (Cst.ClassDefinition.is(node)) return;
      if (hasCstNodeSyntaxError(node)) {
        needsScannerConnectFallback = true;
      }
      if (Cst.SomeEquation.is(node) && !hasCstNodeSyntaxError(node)) {
        const connNode = node.children.find((c) => Cst.ConnectEquation.is(c)) ?? null;
        if (connNode) {
          const lhsText = Cst.ConnectEquation.lhs(connNode)?.text ?? "";
          const rhsText = Cst.ConnectEquation.rhs(connNode)?.text ?? "";
          if (
            connectEndpointReferencesComponent(lhsText, normalizedTargetNames) ||
            connectEndpointReferencesComponent(rhsText, normalizedTargetNames)
          ) {
            deletedConnectStarts.add(node.startIndex);
            edits.push(
              makeOffsetStatementDeleteEdit(docText, maskedText, lines, lineStarts, node.startIndex, node.endIndex),
            );
          }
          return;
        }
      }
      for (const ch of node.children) {
        walkEquationNode(ch);
      }
    };

    for (const ch of composition.children) {
      if (Cst.Element.is(ch)) {
        inspectElementNode(ch);
      } else if (Cst.ElementList.is(ch)) {
        if (hasCstNodeSyntaxError(ch)) needsScannerElementFallback = true;
        for (const grand of ch.children) {
          if (Cst.Element.is(grand)) inspectElementNode(grand);
        }
      } else if (Cst.EquationSection.is(ch)) {
        walkEquationNode(ch);
      } else if (hasCstNodeSyntaxError(ch)) {
        needsScannerElementFallback = true;
        needsScannerConnectFallback = true;
      }
    }
  } else {
    needsScannerElementFallback = true;
    needsScannerConnectFallback = true;
  }

  const missingAnyTargetComp = [...normalizedTargetNames].some((k) => !handledComponentKeys.has(k));

  // 2. Hardened scanner hybrid / fallback pass (covers active syntax errors or unparsed buffers)
  let layout: ReturnType<typeof scanModelicaClassLayout> = null;
  if (needsScannerElementFallback || needsScannerConnectFallback || missingAnyTargetComp) {
    layout = scanModelicaClassLayout(docText, classInstance?.name);
    if (layout) {
      for (const conn of layout.connects) {
        if (deletedConnectStarts.has(conn.startOffset)) continue;
        if (
          connectEndpointReferencesComponent(conn.source, normalizedTargetNames) ||
          connectEndpointReferencesComponent(conn.target, normalizedTargetNames)
        ) {
          deletedConnectStarts.add(conn.startOffset);
          edits.push(
            makeOffsetStatementDeleteEdit(
              docText,
              maskedText,
              lines,
              lineStarts,
              conn.startOffset,
              conn.statementEndOffset,
            ),
          );
        }
      }

      // Group scanned components by `clauseStartOffset` so multi-declarator clauses are always handled atomically
      const clausesByStart = new Map<number, ScannedComponentDecl[]>();
      for (const comp of layout.components) {
        if (handledClauseStarts.has(comp.clauseStartOffset)) continue;
        let bucket = clausesByStart.get(comp.clauseStartOffset);
        if (!bucket) {
          bucket = [];
          clausesByStart.set(comp.clauseStartOffset, bucket);
        }
        bucket.push(comp);
      }

      for (const [clauseStart, group] of clausesByStart) {
        const anyUnhandled = group.some((c) => {
          const key = stripModelicaIdentQuotes(c.name);
          return normalizedTargetNames.has(key) && !handledComponentKeys.has(key);
        });
        if (!anyUnhandled) continue;

        const first = group[0]!;
        const declItems = group.map((c) => ({
          name: c.name,
          identStart: c.identStartOffset,
          declEnd: c.declEndOffset,
        }));
        const clauseEdits = buildClauseDeclaratorDeleteEdits(
          docText,
          maskedText,
          lines,
          lineStarts,
          clauseStart,
          first.clauseEndOffset,
          declItems,
          normalizedTargetNames,
        );
        if (clauseEdits.length > 0) {
          edits.push(...clauseEdits);
          handledClauseStarts.add(clauseStart);
          for (const c of group) {
            const key = stripModelicaIdentQuotes(c.name);
            if (normalizedTargetNames.has(key)) handledComponentKeys.add(key);
          }
        }
      }
    }
  }

  if (edits.length > 0 || layout) {
    return deduplicateAndSort(edits);
  }

  // 3. Last-resort fallback for synthetic unit-test mock ASTs without a full Modelica class wrapper
  getConnectEquationsList(classInstance).forEach((ce) => {
    const { source: c1, target: c2 } = getConnectEndpoints(ce);
    const involvesComponent =
      connectEndpointReferencesComponent(c1, normalizedTargetNames) ||
      connectEndpointReferencesComponent(c2, normalizedTargetNames);
    const eqNode = getConnectEquationStatementNode(ce);
    const rawRange = getNodeRange(eqNode);
    if (involvesComponent && rawRange) {
      const eqRange = expandConnectStatementRange(lines, rawRange);
      edits.push(makeDeleteRange(lines, eqRange.startLine, eqRange.startCol, eqRange.endLine, eqRange.endCol));
    }
  });

  const handledMockParents = new Set<EditableSyntaxNode>();
  for (const name of names) {
    const component = Array.from(classInstance?.components ?? []).find((c) => modelicaIdentMatches(c.name, name));
    if (!component) continue;

    const compNode = getAstNodeFromInstance(component);
    const isDeclLike = (n: EditableSyntaxNode | null | undefined): boolean =>
      Cst.ComponentDeclaration.is(asSyntaxNode(n)) ||
      Cst.Declaration.is(asSyntaxNode(n)) ||
      n?.type === "component_declaration" ||
      n?.type === "declaration";

    let targetDeleteNode = compNode?.parent ?? compNode;
    if (isDeclLike(compNode) && compNode?.parent) {
      if (handledMockParents.has(compNode.parent)) continue;
      const siblingDecls = (compNode.parent.children || []).filter(isDeclLike);
      if (siblingDecls.length > 1) {
        const toDeleteSiblings = siblingDecls.filter((s) => {
          const id = getDeclarationIdentNode(s)?.text?.trim();
          return id ? normalizedTargetNames.has(stripModelicaIdentQuotes(id)) : false;
        });
        const allDeleted = toDeleteSiblings.length === siblingDecls.length;
        handledMockParents.add(compNode.parent);
        if (!allDeleted) {
          const patchRes = CstUnparser.patchAndUnparse({
            target: asUnparserNode(compNode.parent),
            deleteChildren: toDeleteSiblings.map((s) => asUnparserNode(s)),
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
          continue;
        }
        if (
          compNode.parent.parent &&
          (Cst.ComponentClause?.is?.(asSyntaxNode(compNode.parent.parent)) ||
            compNode.parent.parent.type === "component_clause")
        ) {
          targetDeleteNode = compNode.parent.parent;
        }
      }
    } else if (compNode) {
      if (handledMockParents.has(compNode)) continue;
      const nestedDecls: EditableSyntaxNode[] = [];
      const collectDecls = (n: EditableSyntaxNode | null | undefined) => {
        if (!n) return;
        if (isDeclLike(n)) {
          nestedDecls.push(n);
          return;
        }
        for (const ch of n.children || []) collectDecls(ch);
      };
      collectDecls(compNode);
      if (nestedDecls.length > 1) {
        const toDeleteDecls = nestedDecls.filter((d) => {
          const id = getDeclarationIdentNode(d)?.text?.trim();
          return id ? normalizedTargetNames.has(stripModelicaIdentQuotes(id)) : false;
        });
        const allDeleted = toDeleteDecls.length === nestedDecls.length;
        handledMockParents.add(compNode);
        if (toDeleteDecls.length > 0 && toDeleteDecls[0]!.parent && !allDeleted) {
          const patchRes = CstUnparser.patchAndUnparse({
            target: asUnparserNode(toDeleteDecls[0]!.parent),
            deleteChildren: toDeleteDecls.map((d) => asUnparserNode(d)),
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
          continue;
        }
      }
    }

    const compRange = getNodeRange(targetDeleteNode);
    if (compRange) {
      edits.push(makeDeleteRange(lines, compRange.startLine, compRange.startCol, compRange.endLine, compRange.endCol));
    }
  }

  return deduplicateAndSort(edits);
}
