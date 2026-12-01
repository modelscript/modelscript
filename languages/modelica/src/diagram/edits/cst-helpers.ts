// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SyntaxNode as DslSyntaxNode } from "@modelscript/dsl/utils";
import { Cst, type SyntaxNode } from "../../../src-gen/bindings.js";
import { hasClosingSingleQuoteOnLine, isMatrixTransposeAt, maskModelicaCommentsAndStrings } from "../scanner.js";
import type { ModelicaClassInstance, ModelicaComponentInstance } from "../types.js";
import { getTextInRange } from "./identifiers-and-text.js";

export interface EditableSourceRange {
  startPosition?: { row: number; column: number } | undefined;
  endPosition?: { row: number; column: number } | undefined;
  startRow?: number | undefined;
  startCol?: number | undefined;
  endRow?: number | undefined;
  endCol?: number | undefined;
}

export interface EditableSyntaxNode {
  type?: string | undefined;
  text?: string | undefined;
  name?: string | undefined;
  startPosition?: { row: number; column: number } | undefined;
  endPosition?: { row: number; column: number } | undefined;
  sourceRange?: EditableSourceRange | undefined;
  parent?: EditableSyntaxNode | null | undefined;
  children?: EditableSyntaxNode[] | undefined;
  tree?: { sourceCode?: string | undefined } | undefined;
  annotationClause?: EditableSyntaxNode | undefined;
  declaration?: EditableSyntaxNode | undefined;
  identifier?: EditableSyntaxNode | undefined;
  modification?: EditableSyntaxNode | undefined;
  arraySubscripts?: EditableSyntaxNode | undefined;
  description?: EditableSyntaxNode | undefined;
}

export interface ConnectEquationLike {
  lhs?: string | undefined;
  rhs?: string | undefined;
  cstNode?: EditableSyntaxNode | undefined;
  ast?: EditableSyntaxNode | undefined;
  componentReference1?:
    { parts?: Array<{ identifier?: { text: string } | undefined; text?: string | undefined }> | undefined } | undefined;
  componentReference2?:
    { parts?: Array<{ identifier?: { text: string } | undefined; text?: string | undefined }> | undefined } | undefined;
}

export interface ModelicaWasmParserLike {
  parse(source: string): { rootNode?: SyntaxNode | null } | SyntaxNode | null;
}

export function asSyntaxNode(node: EditableSyntaxNode | null | undefined): SyntaxNode | null | undefined {
  return node as SyntaxNode | null | undefined;
}

export function asUnparserNode(node: EditableSyntaxNode): DslSyntaxNode {
  return node as unknown as DslSyntaxNode;
}

export function getAstNodeFromInstance(
  inst: ModelicaClassInstance | ModelicaComponentInstance | null | undefined,
): EditableSyntaxNode | undefined {
  if (!inst) return undefined;
  return (inst["cstNode"] ?? inst["abstractSyntaxNode"]) as EditableSyntaxNode | undefined;
}

export function getConnectEquationsList(
  classInstance: ModelicaClassInstance | null | undefined,
): ConnectEquationLike[] {
  const raw = classInstance?.["connectEquations"];
  return Array.isArray(raw) ? (raw as ConnectEquationLike[]) : [];
}

export function findDescendantModification(
  node: EditableSyntaxNode | null | undefined,
  name: string,
): EditableSyntaxNode | null {
  if (!node) return null;
  const sn = asSyntaxNode(node);
  const cstWithKind = Cst as { kind?: (n: SyntaxNode | null | undefined) => string | undefined };
  const isModificationNode =
    Cst.ElementModification.is(sn) ||
    Cst.Argument.is(sn) ||
    node.type === "element_modification" ||
    node.type === "argument" ||
    node.type === "named_argument" ||
    (typeof cstWithKind.kind === "function" &&
      (cstWithKind.kind(sn) === "element_modification" || cstWithKind.kind(sn) === "argument"));

  const trimmedNodeText = node.text?.trimStart() ?? "";
  const boundaryChar = trimmedNodeText.charCodeAt(name.length);
  const matchesName =
    (trimmedNodeText.startsWith(name) &&
      (trimmedNodeText.length === name.length ||
        boundaryChar <= 32 ||
        boundaryChar === 40 || // '('
        boundaryChar === 61)) || // '='
    node.children?.some(
      (c) =>
        (Cst.Identifier.is(asSyntaxNode(c)) || c.type === "identifier" || c.name === name) && c.text?.trim() === name,
    );

  if (isModificationNode && matchesName) {
    for (const ch of node.children || []) {
      const inner = findDescendantModification(ch, name);
      if (inner) return inner;
    }
    return node;
  }
  for (const ch of node.children || []) {
    const res = findDescendantModification(ch, name);
    if (res) return res;
  }
  return null;
}

export function getNodeRange(
  node: EditableSyntaxNode | null | undefined,
): { startLine: number; startCol: number; endLine: number; endCol: number } | null {
  if (!node) return null;
  if (node.startPosition && node.endPosition) {
    return {
      startLine: node.startPosition.row,
      startCol: node.startPosition.column,
      endLine: node.endPosition.row,
      endCol: node.endPosition.column,
    };
  }
  if (node.sourceRange) {
    const sr = node.sourceRange;
    return {
      startLine: sr.startPosition?.row ?? sr.startRow ?? 0,
      startCol: sr.startPosition?.column ?? sr.startCol ?? 0,
      endLine: sr.endPosition?.row ?? sr.endRow ?? 0,
      endCol: sr.endPosition?.column ?? sr.endCol ?? 0,
    };
  }
  return null;
}

export function getConnectEquationStatementNode(
  connectEq: ConnectEquationLike | null | undefined,
): EditableSyntaxNode | null {
  const rawNode = connectEq?.cstNode ?? connectEq?.ast;
  if (!rawNode) return null;
  const parent = rawNode.parent;
  if (
    parent &&
    (Cst.SomeEquation.is(asSyntaxNode(parent)) || parent.type === "some_equation" || parent.type === "SomeEquation")
  ) {
    return parent;
  }
  return rawNode;
}

/**
 * Expands a connect equation node range so that if the CST node only covers `connect(a, b)`
 * (for example when `.parent` is not populated on a `connect_equation` node), the range is
 * extended through any trailing description string and `annotation(...)` clause up to the
 * statement-terminating `;`.
 */
export function expandConnectStatementRange(
  lines: string[],
  eqRange: { startLine: number; startCol: number; endLine: number; endCol: number },
): { startLine: number; startCol: number; endLine: number; endCol: number } {
  const rawText = getTextInRange(lines, eqRange.startLine, eqRange.startCol, eqRange.endLine, eqRange.endCol);
  if (maskModelicaCommentsAndStrings(rawText).trimEnd().endsWith(";")) {
    return eqRange;
  }

  let parenDepth = 0;
  let inString = false;
  let inQIdent = false;
  let inBlockComment = false;
  let escaped = false;
  const maxLine = Math.min(lines.length - 1, eqRange.endLine + 30);

  for (let l = eqRange.endLine; l <= maxLine; l++) {
    const lineText = lines[l] ?? "";
    if (l > eqRange.endLine && parenDepth === 0 && !inString && !inBlockComment) {
      const trimmed = lineText.trim();
      if (
        trimmed.length > 0 &&
        !trimmed.startsWith("annotation") &&
        !trimmed.startsWith('"') &&
        !trimmed.startsWith("+") &&
        !trimmed.startsWith(";") &&
        !trimmed.startsWith("//") &&
        !trimmed.startsWith("/*")
      ) {
        return eqRange;
      }
    }

    inQIdent = false;
    const startC = l === eqRange.endLine ? eqRange.endCol : 0;
    for (let c = startC; c < lineText.length; c++) {
      const ch = lineText[c]!;
      const next = lineText[c + 1];
      if (inBlockComment) {
        if (ch === "*" && next === "/") {
          inBlockComment = false;
          c++;
        }
        continue;
      }
      if (escaped) {
        escaped = false;
        continue;
      }
      if (inString) {
        if (ch === "\\") {
          escaped = true;
        } else if (ch === '"') {
          inString = false;
        }
        continue;
      }
      if (inQIdent) {
        if (ch === "\\") {
          escaped = true;
        } else if (ch === "'") {
          inQIdent = false;
        }
        continue;
      }
      if (ch === "/" && next === "/") {
        break;
      }
      if (ch === "/" && next === "*") {
        inBlockComment = true;
        c++;
        continue;
      }
      if (ch === '"') {
        inString = true;
        continue;
      }
      if (ch === "'" && !isMatrixTransposeAt(lineText, c) && hasClosingSingleQuoteOnLine(lineText, c)) {
        inQIdent = true;
        continue;
      }
      if (ch === "(" || ch === "{" || ch === "[") {
        parenDepth++;
      } else if (ch === ")" || ch === "}" || ch === "]") {
        if (parenDepth > 0) parenDepth--;
      } else if (ch === ";" && parenDepth === 0) {
        return {
          startLine: eqRange.startLine,
          startCol: eqRange.startCol,
          endLine: l,
          endCol: c,
        };
      }
    }
  }

  return eqRange;
}

export function getAnnotationClauseNode(node: EditableSyntaxNode | null | undefined): EditableSyntaxNode | null {
  if (!node) return null;
  if (node.annotationClause) return node.annotationClause;
  const findAnn = (n: EditableSyntaxNode | null | undefined): EditableSyntaxNode | null => {
    if (!n) return null;
    if (Cst.AnnotationClause.is(asSyntaxNode(n))) return n;
    for (const ch of n.children || []) {
      const res = findAnn(ch);
      if (res) return res;
    }
    return null;
  };
  return findAnn(node);
}

export function getDeclarationIdentNodeFromDecl(
  decl: EditableSyntaxNode | null | undefined,
): EditableSyntaxNode | null {
  if (!decl) return null;
  if (decl.identifier) return decl.identifier;
  if (Cst.Declaration.is(asSyntaxNode(decl))) {
    const cstName = Cst.Declaration.name(asSyntaxNode(decl));
    if (cstName) return cstName;
  }
  const findIdent = (n: EditableSyntaxNode | null | undefined): EditableSyntaxNode | null => {
    if (!n) return null;
    if (Cst.Identifier.is(asSyntaxNode(n))) return n;
    for (const ch of n.children || []) {
      const res = findIdent(ch);
      if (res) return res;
    }
    return null;
  };
  return findIdent(decl);
}

export function getDeclarationNode(
  node: EditableSyntaxNode | null | undefined,
  componentName?: string,
): EditableSyntaxNode | null {
  if (!node) return null;
  if (!componentName) {
    if (node.declaration) return node.declaration;
    if (Cst.ComponentDeclaration.is(asSyntaxNode(node))) {
      const cstDecl = Cst.ComponentDeclaration.declaration(asSyntaxNode(node));
      if (cstDecl) return cstDecl;
    }
  }
  const decls: EditableSyntaxNode[] = [];
  const collectDecls = (n: EditableSyntaxNode | null | undefined) => {
    if (!n) return;
    if (Cst.Declaration.is(asSyntaxNode(n))) {
      decls.push(n);
      return;
    }
    if (n.declaration) {
      decls.push(n.declaration);
      return;
    }
    for (const ch of n.children || []) {
      collectDecls(ch);
    }
  };
  collectDecls(node);
  if (componentName) {
    const matched = decls.find((d) => getDeclarationIdentNodeFromDecl(d)?.text?.trim() === componentName);
    if (matched) return matched;
  }
  return decls[0] ?? null;
}

export function getDeclarationIdentNode(
  node: EditableSyntaxNode | null | undefined,
  componentName?: string,
): EditableSyntaxNode | null {
  if (!node) return null;
  if (componentName) {
    const decl = getDeclarationNode(node, componentName);
    const ident = getDeclarationIdentNodeFromDecl(decl);
    if (ident) return ident;
  }
  if (node.declaration?.identifier) return node.declaration.identifier;
  if (node.identifier) return node.identifier;
  const decl = getDeclarationNode(node, componentName) ?? node;
  return getDeclarationIdentNodeFromDecl(decl);
}

export function getModificationNode(node: EditableSyntaxNode | null | undefined): EditableSyntaxNode | null {
  if (!node) return null;
  const decl = getDeclarationNode(node) ?? node;
  if (decl.modification) return decl.modification;
  if (Cst.Declaration.is(asSyntaxNode(decl))) {
    const cstMod = Cst.Declaration.modification(asSyntaxNode(decl));
    if (cstMod) return cstMod;
  }
  const findMod = (n: EditableSyntaxNode | null | undefined): EditableSyntaxNode | null => {
    if (!n) return null;
    if (Cst.Modification.is(asSyntaxNode(n))) return n;
    for (const ch of n.children || []) {
      const res = findMod(ch);
      if (res) return res;
    }
    return null;
  };
  return findMod(decl);
}

export function getSubscriptsNode(node: EditableSyntaxNode | null | undefined): EditableSyntaxNode | null {
  if (!node) return null;
  const decl = getDeclarationNode(node) ?? node;
  if (decl.arraySubscripts) return decl.arraySubscripts;
  if (Cst.Declaration.is(asSyntaxNode(decl))) {
    const cstSubs = Cst.Declaration.arraySubscripts(asSyntaxNode(decl));
    if (cstSubs) return cstSubs;
  }
  const findSub = (n: EditableSyntaxNode | null | undefined): EditableSyntaxNode | null => {
    if (!n) return null;
    if (Cst.ArraySubscripts.is(asSyntaxNode(n))) return n;
    for (const ch of n.children || []) {
      const res = findSub(ch);
      if (res) return res;
    }
    return null;
  };
  return findSub(decl);
}
