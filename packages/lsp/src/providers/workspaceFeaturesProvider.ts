// SPDX-License-Identifier: AGPL-3.0-or-later

import { CstUnparser, type SyntaxNode } from "@modelscript/dsl";
import type { Tree } from "@modelscript/dsl/utils";
import { synthesizeSemanticRepairs, type OWL2Axiom } from "@modelscript/ontology";
import {
  CodeAction,
  CodeActionKind,
  Connection,
  SymbolKind,
  TextDocuments,
  WorkspaceEdit,
} from "vscode-languageserver";
import { TextDocument } from "vscode-languageserver-textdocument";
import { globalLanguageRegistry } from "../registry/LanguageRegistry.js";
import { collectUniversalDiagnosticCodeActions } from "../services/validation/universal-code-actions.js";
import { resolveCstNameSpan } from "../services/workspace-manager.js";
import { findCstNodesByType, type CstNodeLike, type CstTreeLike } from "../utils/ast-utils.js";
import {
  extractLeafSymbolName,
  extractWordAtOffset,
  findAssignedNumberInLine,
  findScalarAssignmentValue,
  isIdentContCode,
  isIdentStartCode,
  readIdentAt,
  readNumericLiteralAt,
  scanNumericTokensInLine,
  skipWs,
  splitLines,
  uriBasename,
  type NumericSpan,
} from "../utils/lexical-utils.js";
import { getAlmCodeActions } from "./almHover.js";
import { getNativeContractCodeActions, isNativeModelScriptUri } from "./nativeContractSupport.js";
import { collectThreadRenameEdits, type ThreadDocumentLike } from "./threads-language-support.js";
import { getWasmCstReferences } from "./wasm-cst-intelligence.js";

function extractSysmlNodeName(node: CstNodeLike | null | undefined): string | undefined {
  const identNode = findCstNodesByType(node, "identification")[0] ?? findCstNodesByType(node, "identifier")[0];
  const raw = identNode?.text?.trim();
  if (!raw) return undefined;
  const ident = readIdentAt(raw, 0);
  return ident?.token;
}

function resolveSysmlDeclOnLine(
  tree: CstTreeLike | null | undefined,
  cursorRow: number,
  cursorLine: string,
): { kind: "part" | "requirement" | "action"; name: string } | { kind: undefined } {
  const root = tree?.rootNode;
  if (root) {
    const checks: Array<{ types: string[]; kind: "part" | "requirement" | "action" }> = [
      { types: ["part_definition", "PartDefinition"], kind: "part" },
      { types: ["requirement_definition", "RequirementDefinition"], kind: "requirement" },
      {
        types: ["action_definition", "ActionDefinition", "calculation_definition", "CalculationDefinition"],
        kind: "action",
      },
    ];
    for (const c of checks) {
      for (const nodeType of c.types) {
        for (const node of findCstNodesByType(root, nodeType)) {
          if (node?.startPosition?.row === cursorRow) {
            const name = extractSysmlNodeName(node);
            if (name) return { kind: c.kind, name };
          }
        }
      }
    }
  }

  let pos = skipWs(cursorLine, 0);
  const first = readIdentAt(cursorLine, pos);
  if (!first) return { kind: undefined };
  let kw = first;
  if (first.token === "abstract") {
    const nextPos = skipWs(cursorLine, first.next);
    if (nextPos === first.next) return { kind: undefined };
    const nextTok = readIdentAt(cursorLine, nextPos);
    if (!nextTok) return { kind: undefined };
    kw = nextTok;
  }
  const kind =
    kw.token === "part"
      ? "part"
      : kw.token === "requirement"
        ? "requirement"
        : kw.token === "action" || kw.token === "calc"
          ? "action"
          : undefined;
  if (!kind) return { kind: undefined };

  const afterKw = skipWs(cursorLine, kw.next);
  if (afterKw === kw.next) return { kind: undefined };
  const defTok = readIdentAt(cursorLine, afterKw);
  if (!defTok || defTok.token !== "def") return { kind: undefined };
  const afterDef = skipWs(cursorLine, defTok.next);
  if (afterDef === defTok.next) return { kind: undefined };
  const nameTok = readIdentAt(cursorLine, afterDef);
  return nameTok ? { kind, name: nameTok.token } : { kind: undefined };
}

const MODELICA_DECL_ACTION_KEYWORDS = new Set(["model", "block", "study", "process", "class"]);

function resolveModelicaClassOnLine(
  tree: CstTreeLike | null | undefined,
  cursorRow: number,
  cursorLine: string,
): string | undefined {
  const root = tree?.rootNode;
  if (root) {
    for (const node of findCstNodesByType(root, "class_definition")) {
      if (node?.startPosition?.row === cursorRow) {
        const spec = findCstNodesByType(node, "class_specifier")[0] ?? node;
        const idNode = findCstNodesByType(spec, "identifier")[0] ?? findCstNodesByType(spec, "IDENT")[0];
        const raw = idNode?.text?.trim();
        if (raw) return raw;
      }
    }
  }
  const pos = skipWs(cursorLine, 0);
  const kw = readIdentAt(cursorLine, pos);
  if (!kw || !MODELICA_DECL_ACTION_KEYWORDS.has(kw.token)) return undefined;
  const afterKw = skipWs(cursorLine, kw.next);
  if (afterKw === kw.next) return undefined;
  return readIdentAt(cursorLine, afterKw)?.token;
}

function selectBestDriftNumericSpan(
  lineContent: string,
  matches: NumericSpan[],
  expectedVal: number | undefined,
): NumericSpan | undefined {
  let bestMatch: NumericSpan | undefined;
  if (expectedVal !== undefined && matches.length > 0) {
    bestMatch = matches.find((cand) => {
      const parsed = parseFloat(cand.text);
      return (
        Math.abs(parsed - expectedVal) < 1e-6 ||
        Math.abs(parsed - expectedVal) / Math.max(Math.abs(expectedVal), 1) < 1e-4
      );
    });
  }
  if (!bestMatch && matches.length > 0) {
    const eqIdx = lineContent.indexOf("=");
    bestMatch = eqIdx !== -1 ? matches.find((cand) => cand.start >= eqIdx) : matches[matches.length - 1];
  }
  return bestMatch;
}

function findDivisorVariableInLine(lineContent: string): { name: string; start: number; end: number } | undefined {
  let pos = 0;
  while (pos < lineContent.length) {
    const slashIdx = lineContent.indexOf("/", pos);
    if (slashIdx === -1) return undefined;
    const varStart = skipWs(lineContent, slashIdx + 1);
    const ident = readIdentAt(lineContent, varStart);
    if (ident) {
      return { name: ident.token, start: varStart, end: ident.next };
    }
    pos = slashIdx + 1;
  }
  return undefined;
}

type QuickFixRange = { start: { line: number; character: number }; end: { line: number; character: number } };
type QuickFixEdit = { range: QuickFixRange; newText: string };

const CST_NUMERIC_NODE_TYPES = new Set([
  "number",
  "real_literal",
  "integer_literal",
  "unsigned_number",
  "unsigned_integer",
  "float_literal",
  "number_literal",
  "numeric_literal",
  "decimal_literal",
  "scientific_literal",
  "real",
  "integer",
]);

const CST_IDENTIFIER_NODE_TYPES = new Set([
  "identifier",
  "ident",
  "id",
  "name",
  "simple_name",
  "unrestricted_name",
  "component_reference",
]);

const CST_NUMERIC_LEAF_RE = /^[+-]?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[a-zA-Z]?$/;
const CST_PURE_NUMERIC_RE = /^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function isCommentOrStringNode(node: CstNodeLike | null | undefined): boolean {
  const t = (node?.type ?? "").toLowerCase();
  if (!t) return false;
  return (
    t.includes("comment") ||
    t.includes("string") ||
    t === "documentation" ||
    t === "doc_comment" ||
    t === "line_comment" ||
    t === "block_comment"
  );
}

function locateEnclosingCstNode(
  rootNode: CstNodeLike | null | undefined,
  startOffset: number,
  endOffset: number,
  fallbackPos?: { row: number; column: number },
): CstNodeLike | null {
  if (!rootNode) return null;
  const anyRoot = rootNode as CstNodeLike & {
    descendantForIndex?: (start: number, end?: number) => CstNodeLike | null;
    descendantForPosition?: (pos: { row: number; column: number }) => CstNodeLike | null;
  };
  if (typeof anyRoot.descendantForIndex === "function") {
    const safeStart = Math.max(0, startOffset);
    const safeEnd = Math.max(safeStart, endOffset);
    const node = anyRoot.descendantForIndex(safeStart, safeEnd);
    if (node) return node;
  }
  if (fallbackPos && typeof anyRoot.descendantForPosition === "function") {
    const node = anyRoot.descendantForPosition(fallbackPos);
    if (node) return node;
  }
  return null;
}

function climbToEnclosingLineNode(node: CstNodeLike | null, lineIdx: number): CstNodeLike | null {
  let cur = node;
  while (cur?.parent && cur.parent.startPosition?.row === lineIdx) {
    if (!cur.parent.parent && cur.parent.endPosition && cur.parent.endPosition.row > lineIdx) {
      break;
    }
    cur = cur.parent;
  }
  return cur;
}

function collectCstLeafNodes(root: CstNodeLike | null | undefined, lineFilter?: number): CstNodeLike[] {
  if (!root) return [];
  const leaves: CstNodeLike[] = [];
  const walk = (n: CstNodeLike) => {
    if (isCommentOrStringNode(n)) return;
    const cnt = typeof n.childCount === "number" ? n.childCount : (n.children?.length ?? 0);
    if (cnt === 0) {
      if (lineFilter === undefined || n.startPosition?.row === lineFilter) {
        leaves.push(n);
      }
      return;
    }
    for (let i = 0; i < cnt; i++) {
      const ch = typeof n.child === "function" ? n.child(i) : n.children?.[i];
      if (ch) walk(ch);
    }
  };
  walk(root);
  return leaves;
}

function isNumericCstLeaf(node: CstNodeLike): boolean {
  if (isCommentOrStringNode(node)) return false;
  const txt = (node.text ?? "").trim();
  if (!txt || !CST_NUMERIC_LEAF_RE.test(txt)) return false;
  const t = (node.type ?? "").toLowerCase();
  if (
    CST_NUMERIC_NODE_TYPES.has(t) ||
    t.includes("number") ||
    t.includes("literal") ||
    t.includes("int") ||
    t.includes("real") ||
    t.includes("float")
  ) {
    return true;
  }
  return CST_PURE_NUMERIC_RE.test(txt);
}

function isIdentifierCstLeaf(node: CstNodeLike): boolean {
  if (isCommentOrStringNode(node)) return false;
  const txt = (node.text ?? "").trim();
  if (!txt || !isIdentStartCode(txt.charCodeAt(0))) return false;
  for (let i = 1; i < txt.length; i++) {
    if (!isIdentContCode(txt.charCodeAt(i))) return false;
  }
  const t = (node.type ?? "").toLowerCase();
  return CST_IDENTIFIER_NODE_TYPES.has(t) || t.includes("ident") || t.includes("name") || !node.isNamed;
}

function patchCstNodeValue(
  node: CstNodeLike,
  newText: string,
  doc?: { positionAt: (offset: number) => { line: number; character: number } },
): QuickFixEdit | null {
  if (node.startPosition && node.endPosition) {
    try {
      const res = CstUnparser.patchAndUnparse({
        target: node as unknown as SyntaxNode,
        replaceText: newText,
      });
      return {
        range: {
          start: { line: res.edit.range.start.line, character: res.edit.range.start.character },
          end: { line: res.edit.range.end.line, character: res.edit.range.end.character },
        },
        newText: res.edit.newText,
      };
    } catch {
      return {
        range: {
          start: { line: node.startPosition.row, character: node.startPosition.column },
          end: { line: node.endPosition.row, character: node.endPosition.column },
        },
        newText,
      };
    }
  }
  const sOff = node.startIndex ?? node.startOffset;
  const eOff = node.endIndex ?? node.endOffset;
  if (doc && typeof sOff === "number" && typeof eOff === "number") {
    return {
      range: { start: doc.positionAt(sOff), end: doc.positionAt(eOff) },
      newText,
    };
  }
  return null;
}

function resolveSignedNumericNode(signLeaf: CstNodeLike | null, numLeaf: CstNodeLike): CstNodeLike {
  if (signLeaf && numLeaf.parent && signLeaf.parent === numLeaf.parent) {
    const parentText = (numLeaf.parent.text ?? "").trim();
    const expected = `${(signLeaf.text ?? "").trim()}${(numLeaf.text ?? "").trim()}`;
    if (parentText === expected) {
      return numLeaf.parent;
    }
  }
  return numLeaf;
}

function findAssignedNumericNodeInCst(
  rootNode: CstNodeLike | null | undefined,
  startOffset: number,
  endOffset: number,
  lineIdx: number,
  options?: { allowSingleColon?: boolean; allowSign?: boolean },
): CstNodeLike | null {
  const located = locateEnclosingCstNode(rootNode, startOffset, endOffset, { row: lineIdx, column: 0 });
  const enclosing = climbToEnclosingLineNode(located, lineIdx);
  if (!enclosing) return null;
  const leaves = collectCstLeafNodes(enclosing, lineIdx);
  let seenOp = false;
  let signLeaf: CstNodeLike | null = null;
  for (const leaf of leaves) {
    const txt = (leaf.text ?? "").trim();
    if (!seenOp) {
      if (txt === "=" || txt === ":=" || txt === "::=" || (options?.allowSingleColon && txt === ":")) {
        seenOp = true;
      }
      continue;
    }
    if (txt === "-" || txt === "+") {
      signLeaf = leaf;
      continue;
    }
    if (isNumericCstLeaf(leaf)) {
      return options?.allowSign ? resolveSignedNumericNode(signLeaf, leaf) : leaf;
    }
    signLeaf = null;
  }
  return null;
}

interface CstNumericCandidate {
  node: CstNodeLike;
  text: string;
  startCol: number;
}

function collectNumericNodesInCstLine(
  rootNode: CstNodeLike | null | undefined,
  startOffset: number,
  endOffset: number,
  lineIdx: number,
): CstNumericCandidate[] {
  const located = locateEnclosingCstNode(rootNode, startOffset, endOffset, { row: lineIdx, column: 0 });
  const enclosing = climbToEnclosingLineNode(located, lineIdx);
  if (!enclosing) return [];
  const leaves = collectCstLeafNodes(enclosing, lineIdx);
  const out: CstNumericCandidate[] = [];
  let prevSign: CstNodeLike | null = null;
  for (const leaf of leaves) {
    const txt = (leaf.text ?? "").trim();
    if (txt === "-" || txt === "+") {
      prevSign = leaf;
      continue;
    }
    if (isNumericCstLeaf(leaf)) {
      const target = resolveSignedNumericNode(prevSign, leaf);
      const col = target.startPosition?.column ?? leaf.startPosition?.column ?? 0;
      out.push({ node: target, text: (target.text ?? txt).trim(), startCol: col });
    }
    prevSign = null;
  }
  return out;
}

function selectBestDriftNumericNode(
  lineContent: string,
  candidates: CstNumericCandidate[],
  expectedVal: number | undefined,
): CstNumericCandidate | undefined {
  let best: CstNumericCandidate | undefined;
  if (expectedVal !== undefined && candidates.length > 0) {
    best = candidates.find((cand) => {
      const parsed = parseFloat(cand.text);
      return (
        Math.abs(parsed - expectedVal) < 1e-6 ||
        Math.abs(parsed - expectedVal) / Math.max(Math.abs(expectedVal), 1) < 1e-4
      );
    });
  }
  if (!best && candidates.length > 0) {
    const eqIdx = lineContent.indexOf("=");
    best = eqIdx !== -1 ? candidates.find((cand) => cand.startCol >= eqIdx) : candidates[candidates.length - 1];
  }
  return best;
}

function findDivisorIdentifierNodeInCst(
  rootNode: CstNodeLike | null | undefined,
  startOffset: number,
  endOffset: number,
  lineIdx: number,
): { node: CstNodeLike; name: string } | null {
  const located = locateEnclosingCstNode(rootNode, startOffset, endOffset, { row: lineIdx, column: 0 });
  const enclosing = climbToEnclosingLineNode(located, lineIdx);
  if (!enclosing) return null;
  const leaves = collectCstLeafNodes(enclosing, lineIdx);
  for (let i = 0; i + 1 < leaves.length; i++) {
    if ((leaves[i]!.text ?? "").trim() === "/") {
      const rhs = leaves[i + 1]!;
      if (isIdentifierCstLeaf(rhs)) {
        return { node: rhs, name: (rhs.text ?? "").trim() };
      }
    }
  }
  return null;
}

function findMathDomainCallInCst(
  rootNode: CstNodeLike | null | undefined,
  startOffset: number,
  endOffset: number,
  lineIdx: number,
): { fnName: string; argName: string } | null {
  const located = locateEnclosingCstNode(rootNode, startOffset, endOffset, { row: lineIdx, column: 0 });
  const enclosing = climbToEnclosingLineNode(located, lineIdx);
  if (!enclosing) return null;
  const leaves = collectCstLeafNodes(enclosing, lineIdx);
  for (let i = 0; i + 2 < leaves.length; i++) {
    const fnName = (leaves[i]!.text ?? "").trim();
    if ((fnName === "sqrt" || fnName === "log" || fnName === "log10") && (leaves[i + 1]!.text ?? "").trim() === "(") {
      let argParts = "";
      let valid = true;
      let closed = false;
      for (let j = i + 2; j < leaves.length; j++) {
        const tok = (leaves[j]!.text ?? "").trim();
        if (tok === ")") {
          closed = true;
          break;
        }
        if (tok === "." || isIdentifierCstLeaf(leaves[j]!)) {
          argParts += tok;
        } else {
          valid = false;
          break;
        }
      }
      if (closed && valid && argParts.length > 0 && isIdentStartCode(argParts.charCodeAt(0))) {
        return { fnName, argName: argParts };
      }
    }
  }
  return null;
}

function findScalarAssignmentNumericNodeInCst(
  rootNode: CstNodeLike | null | undefined,
  shortVar: string,
): CstNodeLike | null {
  if (!rootNode || !shortVar) return null;
  const leaves = collectCstLeafNodes(rootNode);
  for (let i = 0; i < leaves.length; i++) {
    const leaf = leaves[i]!;
    if (!isIdentifierCstLeaf(leaf) || (leaf.text ?? "").trim() !== shortVar) continue;
    let cur = i + 1;
    if (cur < leaves.length && (leaves[cur]!.text ?? "").trim() === "(") {
      let depth = 1;
      cur++;
      while (cur < leaves.length && depth > 0) {
        const t = (leaves[cur]!.text ?? "").trim();
        if (t === "(") depth++;
        else if (t === ")") depth--;
        cur++;
      }
    }
    if (cur < leaves.length) {
      const op = (leaves[cur]!.text ?? "").trim();
      if (op === "=" || op === ":=") {
        cur++;
        let signLeaf: CstNodeLike | null = null;
        if (cur < leaves.length) {
          const maybeSign = (leaves[cur]!.text ?? "").trim();
          if (maybeSign === "-" || maybeSign === "+") {
            signLeaf = leaves[cur]!;
            cur++;
          }
        }
        if (cur < leaves.length && isNumericCstLeaf(leaves[cur]!)) {
          return resolveSignedNumericNode(signLeaf, leaves[cur]!);
        }
      }
    }
  }
  return null;
}

function findEnclosingBlockCloseOffsetInCst(
  rootNode: CstNodeLike | null | undefined,
  startOffset: number,
  endOffset: number,
  docText: string,
  preferredTypeSubstrings?: readonly string[],
): number {
  const located = locateEnclosingCstNode(rootNode, startOffset, endOffset);
  if (!located) return -1;

  const extractCloseBraceOffset = (node: CstNodeLike): number => {
    const endIdx = node.endIndex ?? node.endOffset;
    const startIdx = node.startIndex ?? node.startOffset ?? 0;
    if (typeof endIdx === "number" && endIdx > startIdx && endIdx <= docText.length) {
      let pos = endIdx - 1;
      while (pos >= startIdx && /\s/.test(docText[pos]!)) pos--;
      if (pos >= startIdx && docText[pos] === "}") {
        return pos;
      }
    }
    return -1;
  };

  let fallbackClose = -1;
  let cur: CstNodeLike | null | undefined = located;
  while (cur) {
    const closeOff = extractCloseBraceOffset(cur);
    if (closeOff >= 0 && closeOff >= startOffset) {
      if (preferredTypeSubstrings && preferredTypeSubstrings.length > 0) {
        const nodeTypeLower = (cur.type ?? "").toLowerCase();
        if (preferredTypeSubstrings.some((sub) => nodeTypeLower.includes(sub))) {
          return closeOff;
        }
        if (fallbackClose < 0) {
          fallbackClose = closeOff;
        }
      } else {
        return closeOff;
      }
    }
    cur = cur.parent;
  }
  return fallbackClose;
}

function findImportVisibilityEditInCst(
  rootNode: CstNodeLike | null | undefined,
  startOffset: number,
  endOffset: number,
  lineIdx: number,
  doc: { positionAt: (offset: number) => { line: number; character: number } },
): QuickFixEdit | null {
  const located = locateEnclosingCstNode(rootNode, startOffset, endOffset, { row: lineIdx, column: 0 });
  const enclosing = climbToEnclosingLineNode(located, lineIdx);
  if (!enclosing) return null;
  const leaves = collectCstLeafNodes(enclosing, lineIdx);
  let visLeaf: CstNodeLike | null = null;
  for (const leaf of leaves) {
    const txt = (leaf.text ?? "").trim();
    if (txt === "public" || txt === "protected") {
      visLeaf = leaf;
      continue;
    }
    if (txt === "import") {
      if (visLeaf) {
        return patchCstNodeValue(visLeaf, "private", doc);
      }
      if (leaf.startPosition) {
        const pos = { line: leaf.startPosition.row, character: leaf.startPosition.column };
        return { range: { start: pos, end: pos }, newText: "private " };
      }
      const sOff = leaf.startIndex ?? leaf.startOffset;
      if (typeof sOff === "number") {
        const pos = doc.positionAt(sOff);
        return { range: { start: pos, end: pos }, newText: "private " };
      }
    }
  }
  return null;
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Finds the insertion position and indentation right before the closing `}` of the enclosing
 * SysML v2 requirement (or part/class/block) block, using CST first and brace scanning as fallback.
 */
function findRequirementBlockInsertLocation(
  docText: string,
  docLines: readonly string[],
  document: TextDocument,
  diagRange: QuickFixRange,
  docTreeRoot: CstNodeLike | null | undefined,
): { insertPos: { line: number; character: number }; indent: string } | null {
  const diagStartOffset = document.offsetAt(diagRange.start);
  const diagEndOffset = document.offsetAt(diagRange.end);
  let closeOffset = findEnclosingBlockCloseOffsetInCst(docTreeRoot, diagStartOffset, diagEndOffset, docText, [
    "requirement",
    "class",
    "part",
    "block",
  ]);

  if (closeOffset < 0) {
    const reqHeaderRe = /^\s*(?:(?:public|private|protected|abstract|individual|variation|variant)\s+)*requirement\b/;
    let reqHeaderLine = -1;
    const diagLine = Math.max(0, Math.min(docLines.length - 1, diagRange.start.line));

    const findMatchingCloseBrace = (startSearchOffset: number): number => {
      let depth = 0;
      let seenOpen = false;
      let inLineComment = false;
      let inBlockComment = false;
      let quoteChar = "";

      for (let idx = startSearchOffset; idx < docText.length; idx++) {
        const ch = docText[idx]!;
        const next = docText[idx + 1] ?? "";
        if (inLineComment) {
          if (ch === "\n") inLineComment = false;
          continue;
        }
        if (inBlockComment) {
          if (ch === "*" && next === "/") {
            inBlockComment = false;
            idx++;
          }
          continue;
        }
        if (quoteChar) {
          if (ch === "\\" && next) {
            idx++;
            continue;
          }
          if (ch === quoteChar) quoteChar = "";
          continue;
        }
        if (ch === "/" && next === "/") {
          inLineComment = true;
          idx++;
          continue;
        }
        if (ch === "/" && next === "*") {
          inBlockComment = true;
          idx++;
          continue;
        }
        if (ch === '"' || ch === "'") {
          quoteChar = ch;
          continue;
        }
        if (ch === "{") {
          seenOpen = true;
          depth++;
        } else if (ch === "}" && seenOpen) {
          depth--;
          if (depth === 0) return idx;
        }
      }
      return -1;
    };

    if (reqHeaderRe.test(docLines[diagLine] ?? "")) {
      reqHeaderLine = diagLine;
    } else {
      for (let r = diagLine - 1; r >= 0; r--) {
        if (!reqHeaderRe.test(docLines[r] ?? "")) continue;
        const candStart = document.offsetAt({ line: r, character: 0 });
        const candClose = findMatchingCloseBrace(candStart);
        if (candClose > diagStartOffset) {
          reqHeaderLine = r;
          break;
        }
      }
    }

    const searchStart = reqHeaderLine >= 0 ? document.offsetAt({ line: reqHeaderLine, character: 0 }) : diagStartOffset;
    closeOffset = findMatchingCloseBrace(searchStart);
  }

  if (closeOffset < 0) return null;
  const closePos = document.positionAt(closeOffset);
  const closeLineText = docLines[closePos.line] ?? "";
  const prefixBeforeBrace = closeLineText.slice(0, closePos.character);
  const isBraceOnOwnLine = prefixBeforeBrace.trim().length === 0;
  const insertPos = isBraceOnOwnLine ? { line: closePos.line, character: 0 } : closePos;
  const indent = isBraceOnOwnLine ? `${prefixBeforeBrace}  ` : "  ";
  return { insertPos, indent };
}

/**
 * Builds a QuickFix edit for Modelica `M4160` (`each-prefix-violation`), inserting `each `
 * on array component scalar modifications or removing spurious `each ` on scalar components.
 */
function buildM4160EachPrefixFix(
  document: TextDocument,
  diagnostic: { range: QuickFixRange; message: string },
  docText: string,
  docLines: readonly string[],
): { title: string; edit: QuickFixEdit } | null {
  const modName = /Invalid\s+'each'\s+modifier\s+on\s+'([^']+)'/i.exec(diagnostic.message)?.[1];
  const isSpurious = /not\s+allowed\s+on\s+scalar|spurious/i.test(diagnostic.message);
  const isMissing = !isSpurious && /requires\s+'each'/i.test(diagnostic.message);
  if (!isSpurious && !isMissing) return null;

  const diagStartOff = document.offsetAt(diagnostic.range.start);
  const diagEndOff = document.offsetAt(diagnostic.range.end);
  const rangeSlice = docText.slice(diagStartOff, diagEndOff);
  const lineIdx = Math.max(0, Math.min(docLines.length - 1, diagnostic.range.start.line));
  const lineText = docLines[lineIdx] ?? "";
  const lineStartOff = document.offsetAt({ line: lineIdx, character: 0 });

  if (isMissing) {
    let insertOff = -1;
    if (modName) {
      const modEsc = escapeRegExpLiteral(modName);
      const inRangeRe = new RegExp(`\\b(${modEsc})\\b(?=\\s*(?:=|\\(|$))`);
      const mRange = inRangeRe.exec(rangeSlice);
      if (mRange) {
        insertOff = diagStartOff + mRange.index;
      } else {
        // Prefer modifier position (after '(' or '=' pattern) to avoid matching component name
        const parenIdx = lineText.indexOf("(");
        const searchStart = parenIdx >= 0 ? parenIdx + 1 : 0;
        const modCallRe = new RegExp(`\\b(${modEsc})\\b(?=\\s*(?:=|\\())`, "g");
        modCallRe.lastIndex = searchStart;
        const mLine = modCallRe.exec(lineText) ?? new RegExp(`\\b(${modEsc})\\b`).exec(lineText.slice(searchStart));
        if (mLine) {
          const relIdx = mLine.index >= searchStart ? mLine.index : searchStart + mLine.index;
          insertOff = lineStartOff + relIdx;
        }
      }
    } else if (rangeSlice.trim().length > 0 && !/^\s*each\b/.test(rangeSlice)) {
      const leadWs = rangeSlice.length - rangeSlice.trimStart().length;
      insertOff = diagStartOff + leadWs;
    }

    if (insertOff < 0) return null;
    const prefixBefore = docText.slice(Math.max(0, insertOff - 16), insertOff);
    if (/\beach\s+$/.test(prefixBefore)) return null;
    const pos = document.positionAt(insertOff);
    return {
      title: modName ? `Insert 'each' prefix before '${modName}'` : "Insert 'each' prefix",
      edit: { range: { start: pos, end: pos }, newText: "each " },
    };
  }

  // Spurious `each` removal
  const escapedMod = modName ? escapeRegExpLiteral(modName) : "";
  const rangeEachRe = escapedMod ? new RegExp(`\\beach[ \\t]+(?=${escapedMod}\\b)`) : /\beach[ \t]+/;
  const mRangeEach = rangeEachRe.exec(rangeSlice) ?? /\beach[ \t]+/.exec(rangeSlice);
  let delStart = -1;
  let delEnd = -1;
  if (mRangeEach) {
    delStart = diagStartOff + mRangeEach.index;
    delEnd = delStart + mRangeEach[0].length;
  } else {
    const lineEachRe = escapedMod ? new RegExp(`\\beach[ \\t]+(?=${escapedMod}\\b)`) : /\beach[ \t]+/;
    const mLineEach = lineEachRe.exec(lineText) ?? /\beach[ \t]+/.exec(lineText);
    if (mLineEach) {
      delStart = lineStartOff + mLineEach.index;
      delEnd = delStart + mLineEach[0].length;
    }
  }
  if (delStart < 0 || delEnd <= delStart) return null;
  return {
    title: modName ? `Remove spurious 'each' prefix from '${modName}'` : "Remove spurious 'each' prefix",
    edit: {
      range: { start: document.positionAt(delStart), end: document.positionAt(delEnd) },
      newText: "",
    },
  };
}

/**
 * Builds a QuickFix edit for Modelica `M4163` (`deprecated-annotation`), replacing legacy `Hide`
 * with `HideResult` when the diagnostic recommends `'HideResult = true'`.
 */
function buildM4163DeprecatedAnnotationFix(
  document: TextDocument,
  diagnostic: { range: QuickFixRange; message: string },
  docText: string,
  docLines: readonly string[],
): { title: string; edit: QuickFixEdit } | null {
  if (!/'HideResult\s*=\s*true'/i.test(diagnostic.message)) return null;

  const diagStartOff = document.offsetAt(diagnostic.range.start);
  const diagEndOff = document.offsetAt(diagnostic.range.end);
  const rangeSlice = docText.slice(diagStartOff, diagEndOff);

  let replaceStart = -1;
  let replaceEnd = -1;
  const mRange = /\bHide\b/.exec(rangeSlice);
  if (mRange) {
    replaceStart = diagStartOff + mRange.index;
    replaceEnd = replaceStart + mRange[0].length;
  } else {
    const lineIdx = Math.max(0, Math.min(docLines.length - 1, diagnostic.range.start.line));
    const lineText = docLines[lineIdx] ?? "";
    const mLine = /\bHide\b/.exec(lineText);
    if (mLine) {
      const lineStartOff = document.offsetAt({ line: lineIdx, character: 0 });
      replaceStart = lineStartOff + mLine.index;
      replaceEnd = replaceStart + mLine[0].length;
    }
  }
  if (replaceStart < 0 || replaceEnd <= replaceStart) return null;

  return {
    title: "Replace deprecated 'Hide' with 'HideResult'",
    edit: {
      range: { start: document.positionAt(replaceStart), end: document.positionAt(replaceEnd) },
      newText: "HideResult",
    },
  };
}

/**
 * Builds a QuickFix edit for Modelica `M4167` (`missing-homotopy-hint`), wrapping the nonlinear
 * term with the `homotopy(actual, simplified)` suggestion from the diagnostic message.
 */
function buildM4167MissingHomotopyFix(
  document: TextDocument,
  diagnostic: { range: QuickFixRange; message: string },
  docText: string,
  docLines: readonly string[],
): { title: string; edit: QuickFixEdit } | null {
  const suggestion = /\bconsider\s+'(homotopy\([\s\S]*\))'\s*\.?\s*$/i.exec(diagnostic.message)?.[1]?.trim();
  if (!suggestion) return null;

  const exprText = /Nonlinear initialization term\s+'([^']+)'/i.exec(diagnostic.message)?.[1]?.trim();
  const diagStartOff = document.offsetAt(diagnostic.range.start);
  const diagEndOff = document.offsetAt(diagnostic.range.end);
  const rangeSlice = docText.slice(diagStartOff, diagEndOff);

  let targetRange: QuickFixRange | null = null;
  if (exprText) {
    if (rangeSlice.trim() === exprText) {
      const leadWs = rangeSlice.length - rangeSlice.trimStart().length;
      const trailWs = rangeSlice.length - rangeSlice.trimEnd().length;
      targetRange = {
        start: document.positionAt(diagStartOff + leadWs),
        end: document.positionAt(Math.max(diagStartOff + leadWs, diagEndOff - trailWs)),
      };
    } else {
      const idxInRange = rangeSlice.indexOf(exprText);
      if (idxInRange >= 0) {
        const s = diagStartOff + idxInRange;
        targetRange = { start: document.positionAt(s), end: document.positionAt(s + exprText.length) };
      } else {
        const lineIdx = Math.max(0, Math.min(docLines.length - 1, diagnostic.range.start.line));
        const lineText = docLines[lineIdx] ?? "";
        const idxInLine = lineText.indexOf(exprText);
        if (idxInLine >= 0) {
          const s = document.offsetAt({ line: lineIdx, character: 0 }) + idxInLine;
          targetRange = { start: document.positionAt(s), end: document.positionAt(s + exprText.length) };
        }
      }
    }
  }
  if (!targetRange && rangeSlice.trim().length > 0) {
    targetRange = diagnostic.range;
  }
  if (!targetRange) return null;

  return {
    title: exprText ? `Wrap '${exprText}' with homotopy(...)` : "Wrap nonlinear term with homotopy(...)",
    edit: { range: targetRange, newText: suggestion },
  };
}

/**
 * Builds QuickFix edits for Modelica `M7826` (`formal-init-interpolant-repair`) by extracting
 * CEGIS-synthesized `start` or parameter value repairs and applying them to target declarations.
 */
function buildM7826InitInterpolantEdits(
  document: TextDocument,
  diagnostic: { range: QuickFixRange; message: string },
  docText: string,
  docLines: readonly string[],
): { title: string; edits: QuickFixEdit[] } | null {
  const repairs: Array<{ key: string; val: string }> = [];
  const tail = /suggested repair:\s*(.+?)\s*\.?\s*$/i.exec(diagnostic.message)?.[1];
  if (tail) {
    const pairRe = /([A-Za-z_]\w*)\s*=\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/g;
    let m: RegExpExecArray | null;
    while ((m = pairRe.exec(tail)) !== null) {
      repairs.push({ key: m[1]!, val: m[2]! });
    }
  }
  if (repairs.length === 0) {
    const startMatch = /\bstart\s*=\s*([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/i.exec(diagnostic.message);
    if (startMatch) {
      repairs.push({ key: "start", val: startMatch[1]! });
    }
  }
  if (repairs.length === 0) return null;

  const diagLine = Math.max(0, Math.min(docLines.length - 1, diagnostic.range.start.line));

  const declPattern =
    /^\s*(?:(?:public|protected|final|replaceable|inner|outer|flow|stream|discrete)\s+)*(?:(parameter|constant)\s+)?(?:Real|Integer|Boolean|String|Modelica\.[A-Za-z0-9_.]+|[A-Z][A-Za-z0-9_.]*)\s+([A-Za-z_]\w*)/;

  const findDeclarationLine = (
    varName: string,
  ): { lineIdx: number; isParamOrConst: boolean; nameEndCol: number } | null => {
    const matchesLine = (idx: number): { lineIdx: number; isParamOrConst: boolean; nameEndCol: number } | null => {
      const lt = docLines[idx] ?? "";
      const dm = declPattern.exec(lt);
      if (!dm) return null;
      if (varName !== "start" && dm[2] !== varName) return null;
      return {
        lineIdx: idx,
        isParamOrConst: Boolean(dm[1]),
        nameEndCol: dm.index + dm[0].length,
      };
    };

    const onDiag = matchesLine(diagLine);
    if (onDiag) return onDiag;

    let best: { lineIdx: number; isParamOrConst: boolean; nameEndCol: number } | null = null;
    let bestDist = Infinity;
    for (let i = 0; i < docLines.length; i++) {
      const m = matchesLine(i);
      if (m) {
        const dist = Math.abs(i - diagLine);
        if (dist < bestDist) {
          bestDist = dist;
          best = m;
        }
      }
    }
    return best;
  };

  const edits: QuickFixEdit[] = [];
  const labels: string[] = [];

  for (const { key, val } of repairs) {
    const decl = findDeclarationLine(key);
    if (!decl) continue;
    const lineText = docLines[decl.lineIdx] ?? "";
    const lineStartOff = document.offsetAt({ line: decl.lineIdx, character: 0 });
    let scanPos = decl.nameEndCol;

    // Skip optional array subscripts `[...]` after identifier
    const afterNameWs = skipWs(lineText, scanPos);
    if (lineText[afterNameWs] === "[") {
      let bDepth = 0;
      for (let i = afterNameWs; i < lineText.length; i++) {
        if (lineText[i] === "[") bDepth++;
        else if (lineText[i] === "]") {
          bDepth--;
          if (bDepth === 0) {
            scanPos = i + 1;
            break;
          }
        }
      }
    }

    // Locate optional `(...)` modifier list and top-level `= <binding>`
    let modOpen = -1;
    let modClose = -1;
    let bindEqIdx = -1;
    let parenDepth = 0;
    let inStr = false;
    for (let i = scanPos; i < lineText.length; i++) {
      const ch = lineText[i]!;
      if (inStr) {
        if (ch === "\\" && i + 1 < lineText.length) i++;
        else if (ch === '"') inStr = false;
        continue;
      }
      if (ch === '"') {
        inStr = true;
        continue;
      }
      if (ch === "(") {
        if (parenDepth === 0 && modOpen < 0 && bindEqIdx < 0) {
          // Ensure we didn't hit `annotation(`
          const before = lineText.slice(scanPos, i).trim();
          if (!/\bannotation$/.test(before)) {
            modOpen = i;
          }
        }
        parenDepth++;
      } else if (ch === ")" && parenDepth > 0) {
        parenDepth--;
        if (parenDepth === 0 && modOpen >= 0 && modClose < 0) {
          modClose = i;
        }
      } else if (parenDepth === 0) {
        if (ch === "=" && lineText[i - 1] !== ":" && lineText[i + 1] !== "=") {
          bindEqIdx = i;
          break;
        }
        if (ch === ";" || lineText.slice(i).startsWith("annotation")) {
          break;
        }
      }
    }

    if (decl.isParamOrConst && bindEqIdx >= 0) {
      let rhsEnd = lineText.indexOf(";", bindEqIdx + 1);
      const annIdx = lineText.indexOf("annotation", bindEqIdx + 1);
      if (annIdx >= 0 && (rhsEnd < 0 || annIdx < rhsEnd)) rhsEnd = annIdx;
      if (rhsEnd < 0) rhsEnd = lineText.length;
      const rhsRaw = lineText.slice(bindEqIdx + 1, rhsEnd);
      const leadWs = rhsRaw.length - rhsRaw.trimStart().length;
      const trailWs = rhsRaw.length - rhsRaw.trimEnd().length;
      const valStart = lineStartOff + bindEqIdx + 1 + leadWs;
      const valEnd = lineStartOff + rhsEnd - trailWs;
      const curVal = docText.slice(valStart, valEnd);
      if (curVal !== val) {
        edits.push({
          range: { start: document.positionAt(valStart), end: document.positionAt(valEnd) },
          newText: val,
        });
        labels.push(`${key} = ${val}`);
      }
      continue;
    }

    if (modOpen >= 0 && modClose > modOpen) {
      const inner = lineText.slice(modOpen + 1, modClose);
      const startAttrRe = /\bstart\s*=\s*([^\s,)]+)/;
      const sm = startAttrRe.exec(inner);
      if (sm && sm[1] !== undefined) {
        const oldValOffsetInInner = sm.index + sm[0].lastIndexOf(sm[1]);
        const absStart = lineStartOff + modOpen + 1 + oldValOffsetInInner;
        const absEnd = absStart + sm[1].length;
        if (sm[1] !== val) {
          edits.push({
            range: { start: document.positionAt(absStart), end: document.positionAt(absEnd) },
            newText: val,
          });
          labels.push(`${key}(start = ${val})`);
        }
      } else {
        const insertOff = lineStartOff + modClose;
        const pos = document.positionAt(insertOff);
        const sep = inner.trim().length > 0 ? ", " : "";
        edits.push({
          range: { start: pos, end: pos },
          newText: `${sep}start = ${val}`,
        });
        labels.push(`${key}(start = ${val})`);
      }
    } else {
      const insertOff = lineStartOff + scanPos;
      const pos = document.positionAt(insertOff);
      edits.push({
        range: { start: pos, end: pos },
        newText: `(start = ${val})`,
      });
      labels.push(`${key}(start = ${val})`);
    }
  }

  if (edits.length === 0) return null;
  return {
    title: `Apply CEGIS initialization repair (${labels.join(", ")})`,
    edits,
  };
}

function parseFuncCallSingleArg(termText: string, fnName: string): string | undefined {
  if (!termText.startsWith(fnName)) return undefined;
  const openPos = skipWs(termText, fnName.length);
  if (termText[openPos] !== "(" || !termText.endsWith(")")) return undefined;
  const inner = termText.slice(openPos + 1, -1);
  if (inner.includes("(") || inner.includes(")")) return undefined;
  const trimmed = inner.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function findFirstIdent(text: string): string | undefined {
  for (let i = 0; i < text.length; i++) {
    if (isIdentStartCode(text.charCodeAt(i))) {
      return readIdentAt(text, i)?.token;
    }
  }
  return undefined;
}

interface NonlinearSimpOptions {
  startVal?: number | undefined;
  power?: number | undefined;
  arg?: string | undefined;
}

interface WorkspaceSymbolEntryLike {
  id: number;
  name: string;
  kind: string;
  parentId?: number | null | undefined;
  resourceId?: string | undefined;
  startOffset: number;
  endOffset: number;
}

interface WorkspaceSymbolIndexLike {
  symbols: Map<number, WorkspaceSymbolEntryLike>;
  byName: Map<string, number[]>;
  childrenOf?: Map<number | null, number[]> | undefined;
  tggCorrespondenceIndexer?:
    | {
        getSlotsForSymbol?(id: number): number[];
        hypergraph?: {
          getRecord?(slot: number): { isRemoved?: boolean; domainNodes?: Record<string, unknown> } | null | undefined;
        };
      }
    | undefined;
}

interface WorkspaceIndexSourceLike {
  getIndexAsync?(): Promise<WorkspaceSymbolIndexLike | null | undefined>;
  getIndex?(opts?: { eager?: boolean }): WorkspaceSymbolIndexLike | null | undefined;
  symbols?: Map<number, WorkspaceSymbolEntryLike> | undefined;
  byName?: Map<string, number[]> | undefined;
  childrenOf?: Map<number | null, number[]> | undefined;
}

export interface WorkspaceDocTreeEntryLike {
  text?: string | undefined;
  tree?: (CstTreeLike & { rootNode: SyntaxNode & CstNodeLike }) | CstTreeLike | null | undefined;
}

export interface WorkspaceFeaturesManagerLike {
  getWorkspaceIndex?(langId: string): WorkspaceIndexSourceLike | null | undefined;
  allWorkspaceIndices?: ReadonlyMap<string, WorkspaceIndexSourceLike | null> | undefined;
}

interface ReasonerDiagnosticData {
  suggestedValue?: number | string | undefined;
  currentValue?: number | undefined;
  param?: string | undefined;
  counterpartLang?: string | undefined;
  counterpartUri?: string | undefined;
  counterpartRange?:
    { start: { line: number; character: number }; end: { line: number; character: number } } | undefined;
  requiredLimit?: number | string | undefined;
  provenBound?: number | string | undefined;
  standardClause?: string | undefined;
  varName?: string | undefined;
  authoritativeLang?: string | undefined;
  authoritativeUri?: string | undefined;
  proofChain?: string[] | undefined;
  minimalConflictCore?: readonly OWL2Axiom[] | undefined;
}

function parseNonlinearSimplification(
  termText: string,
  deriveSimp: (kind: string, varName: string, options?: NonlinearSimpOptions) => string,
): string {
  const trimmed = termText.trim();
  const ident = readIdentAt(trimmed, 0);
  if (ident) {
    const afterIdent = skipWs(trimmed, ident.next);
    if (trimmed[afterIdent] === "^") {
      const expStart = skipWs(trimmed, afterIdent + 1);
      const expSpan = readNumericLiteralAt(trimmed, expStart);
      if (expSpan && expSpan.end === trimmed.length) {
        return deriveSimp("power", ident.token, { power: parseFloat(expSpan.text) });
      }
    } else if (trimmed[afterIdent] === "*") {
      const rhsStart = skipWs(trimmed, afterIdent + 1);
      const arg = parseFuncCallSingleArg(trimmed.slice(rhsStart), "abs");
      if (arg === ident.token) {
        return deriveSimp("quadratic_drag", ident.token);
      }
    }
  }

  const starIdx = trimmed.indexOf("*");
  if (trimmed.startsWith("abs") && starIdx !== -1) {
    const lhsArg = parseFuncCallSingleArg(trimmed.slice(0, starIdx).trimEnd(), "abs");
    if (lhsArg) {
      const rhsIdent = trimmed.slice(starIdx + 1).trim();
      if (rhsIdent === lhsArg) {
        return deriveSimp("quadratic_drag", lhsArg);
      }
    }
  }

  const expArg = parseFuncCallSingleArg(trimmed, "exp");
  if (expArg) {
    return deriveSimp("exp", findFirstIdent(expArg) || "x", { arg: expArg });
  }

  const sqrtArg = parseFuncCallSingleArg(trimmed, "sqrt");
  if (sqrtArg) {
    return deriveSimp("sqrt", findFirstIdent(sqrtArg) || "x", { arg: sqrtArg });
  }

  return `/* linear proxy */ ${termText}`;
}

function extractLineAfterLabel(text: string, label: string): string | undefined {
  const idx = text.indexOf(label);
  if (idx === -1) return undefined;
  const start = skipWs(text, idx + label.length);
  const nl = text.indexOf("\n", start);
  const slice = (nl === -1 ? text.slice(start) : text.slice(start, nl)).trimEnd();
  return slice.length > 0 ? slice : undefined;
}

export function registerWorkspaceFeaturesProvider(
  connection: Connection,
  documents: TextDocuments<TextDocument>,
  documentTrees: ReadonlyMap<string, WorkspaceDocTreeEntryLike>,
  flushValidation: (uri: string) => Promise<void>,
  getUnifiedIndex: (isSysML2: boolean) => Promise<WorkspaceSymbolIndexLike | null | undefined>,
  getResolverOrIndex?: (() => WorkspaceIndexSourceLike | WorkspaceIndexSourceLike[] | null | undefined) | unknown,
  getGlobalWorkspaceIndex?: () => WorkspaceIndexSourceLike | WorkspaceIndexSourceLike[] | null | undefined,
  workspaceManager?: WorkspaceFeaturesManagerLike,
) {
  const getWorkspaceIndex: () => WorkspaceIndexSourceLike | WorkspaceIndexSourceLike[] | null | undefined =
    typeof getResolverOrIndex === "function" && getGlobalWorkspaceIndex === undefined
      ? (getResolverOrIndex as () => WorkspaceIndexSourceLike | WorkspaceIndexSourceLike[] | null | undefined)
      : getGlobalWorkspaceIndex || (() => null);

  type SymbolEntryLike = WorkspaceSymbolEntryLike;
  type SymbolIndexLike = WorkspaceSymbolIndexLike;

  const isDecl = (entry: SymbolEntryLike): boolean => {
    return entry.kind !== "Reference" && entry.kind !== "ConnectEquation" && entry.kind !== "FunctionCall";
  };

  const resolveRef = (entry: SymbolEntryLike, index: SymbolIndexLike): SymbolEntryLike[] => {
    if (isDecl(entry)) return [entry];
    let current = entry.parentId ?? null;
    while (current !== null && current !== undefined) {
      const children = index.childrenOf?.get(current) || [];
      for (const childId of children) {
        const sym = index.symbols.get(childId);
        if (sym && sym.name === entry.name && isDecl(sym)) {
          return [sym];
        }
      }
      const parent = index.symbols.get(current);
      current = parent?.parentId ?? null;
    }
    const ids = index.byName.get(entry.name) || [];
    const decls: SymbolEntryLike[] = [];
    for (const id of ids) {
      const sym = index.symbols.get(id);
      if (sym && isDecl(sym)) decls.push(sym);
    }
    return decls;
  };

  const findRefs = (declId: number, index: SymbolIndexLike): SymbolEntryLike[] => {
    const decl = index.symbols.get(declId);
    if (!decl) return [];
    const ids = index.byName.get(decl.name) || [];
    const refs: SymbolEntryLike[] = [];
    for (const id of ids) {
      const sym = index.symbols.get(id);
      if (sym && !isDecl(sym)) {
        const resolved = resolveRef(sym, index);
        if (resolved.some((d) => d.id === declId)) {
          refs.push(sym);
        }
      }
    }
    return refs;
  };

  connection.onReferences(async (params) => {
    await flushValidation(params.textDocument.uri);
    const document = documents.get(params.textDocument.uri);
    if (!document) return [];

    const offset = document.offsetAt(params.position);
    const text = document.getText();

    const refPlugin = globalLanguageRegistry.getPluginForUri(params.textDocument.uri, text);
    if (refPlugin?.customHandlers?.references) {
      const refs = refPlugin.customHandlers.references(offset, text, params.textDocument.uri);
      if (refs && refs.length > 0) return refs;
    }

    const lowerUri = params.textDocument.uri.toLowerCase();
    const isSysML2 = lowerUri.endsWith(".sysml") || lowerUri.endsWith(".sysml2") || lowerUri.endsWith(".kerml");
    let unifiedIndex: WorkspaceSymbolIndexLike | null | undefined = null;
    if (refPlugin?.id && refPlugin.id !== "modelica" && !isSysML2) {
      const pluginWsIdx =
        (refPlugin.workspaceIndex as WorkspaceIndexSourceLike | undefined) ??
        workspaceManager?.getWorkspaceIndex?.(refPlugin.id);
      if (pluginWsIdx) {
        unifiedIndex =
          typeof pluginWsIdx.getIndexAsync === "function"
            ? await pluginWsIdx.getIndexAsync()
            : typeof pluginWsIdx.getIndex === "function"
              ? pluginWsIdx.getIndex()
              : (pluginWsIdx as WorkspaceSymbolIndexLike);
      }
    }
    if (!unifiedIndex) {
      unifiedIndex = isSysML2 ? await getUnifiedIndex(true) : await getUnifiedIndex(false);
    }
    const cstReferencesFallback = () => {
      try {
        const cached = documentTrees.get(params.textDocument.uri);
        const tree = cached?.tree;
        if (tree && "rootNode" in tree && tree.rootNode) {
          return getWasmCstReferences(tree as unknown as Tree, params.textDocument.uri, params.position);
        }
      } catch {
        // CST references fallback unavailable
      }
      return [];
    };

    if (!unifiedIndex?.symbols) return cstReferencesFallback();
    let adjOffset = offset;
    if (
      adjOffset > 0 &&
      !isIdentContCode(text.charCodeAt(adjOffset)) &&
      isIdentContCode(text.charCodeAt(adjOffset - 1))
    ) {
      adjOffset--;
    }
    const { token: word, start: ws, end: we } = extractWordAtOffset(text, adjOffset);
    if (ws >= we || offset < ws || offset > we) {
      return cstReferencesFallback();
    }

    let targetEntry: SymbolEntryLike | null = null;

    for (const entry of unifiedIndex.symbols.values()) {
      const eStart = entry.startOffset;
      const eEnd = entry.endOffset;
      if (entry.resourceId === params.textDocument.uri && eStart <= offset && offset < eEnd) {
        const targetStart = targetEntry ? targetEntry.startOffset : 0;
        const targetEnd = targetEntry ? targetEntry.endOffset : 0;
        if (!targetEntry || eEnd - eStart < targetEnd - targetStart) {
          targetEntry = entry;
        }
      }
    }

    if (!targetEntry) return cstReferencesFallback();

    if (targetEntry.kind === "Class" && word !== targetEntry.name) {
      const child = Array.from(unifiedIndex.symbols.values() as Iterable<SymbolEntryLike>).find(
        (s) => s.resourceId === params.textDocument.uri && s.parentId === targetEntry!.id && s.name === word,
      );
      if (child) {
        targetEntry = child;
      }
    }

    // Find the declarations this symbol refers to (or itself if it is a declaration)
    let declarationIds: number[] = [];
    if (isDecl(targetEntry)) {
      declarationIds = [targetEntry.id];
    } else {
      const decls = resolveRef(targetEntry, unifiedIndex);
      declarationIds = decls.map((d) => d.id);
    }

    // Expand declarationIds with cross-language TGG counterparts from TggCorrespondenceIndexer
    const corrIndexer = unifiedIndex?.tggCorrespondenceIndexer;
    if (corrIndexer && typeof corrIndexer.getSlotsForSymbol === "function") {
      const expanded = new Set<number>(declarationIds);
      for (const baseId of declarationIds) {
        for (const slot of corrIndexer.getSlotsForSymbol(baseId)) {
          const rec = corrIndexer.hypergraph?.getRecord?.(slot);
          if (!rec || rec.isRemoved || !rec.domainNodes) continue;
          for (const memberId of Object.values(rec.domainNodes)) {
            if (typeof memberId === "number") expanded.add(memberId);
          }
        }
      }
      declarationIds = Array.from(expanded);
    }

    const results: Array<{
      uri: string;
      range: { start: { line: number; character: number }; end: { line: number; character: number } };
    }> = [];
    const seen = new Set<string>();

    const addLocation = (uri: string, startOffset: number, endOffset: number) => {
      let text = documents.get(uri)?.getText();
      if (!text) {
        const cached = documentTrees.get(uri);
        if (cached) text = cached.text;
      }
      if (!text) return;

      const dummyDoc = TextDocument.create(uri, "temp", 1, text);
      const start = dummyDoc.positionAt(startOffset);
      const end = dummyDoc.positionAt(endOffset);
      const key = `${uri}:${start.line}:${start.character}`;

      if (!seen.has(key)) {
        seen.add(key);
        results.push({ uri, range: { start, end } });
      }
    };

    for (const declId of declarationIds) {
      // Include declaration
      const declEntry = unifiedIndex.symbols.get(declId);
      if (declEntry && declEntry.resourceId) {
        const declTree = documentTrees.get(declEntry.resourceId)?.tree;
        const cstSpan = resolveCstNameSpan(declEntry as Parameters<typeof resolveCstNameSpan>[0], declTree);
        if (cstSpan) {
          addLocation(declEntry.resourceId, cstSpan.startOffset, cstSpan.endOffset);
        } else {
          addLocation(declEntry.resourceId, declEntry.startOffset, declEntry.endOffset);
        }
      }
      // Include references
      const refs = findRefs(declId, unifiedIndex);
      for (const ref of refs) {
        if (ref.resourceId) {
          addLocation(ref.resourceId, ref.startOffset, ref.endOffset);
        }
      }
    }

    return results.length > 0 ? results : cstReferencesFallback();
  });

  connection.onPrepareRename?.((params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return null;
    const text = document.getText();
    const offset = document.offsetAt(params.position);
    let start = offset;
    let end = offset;
    const isIdent = (ch: string) => /[A-Za-z0-9_$]/.test(ch);
    while (start > 0 && isIdent(text[start - 1]!)) start--;
    while (end < text.length && isIdent(text[end]!)) end++;
    if (end <= start) return null;
    const placeholder = text.slice(start, end);
    if (/^\d+$/.test(placeholder)) return null;
    return {
      range: {
        start: document.positionAt(start),
        end: document.positionAt(end),
      },
      placeholder,
    };
  });

  connection.onRenameRequest(async (params) => {
    const document = documents.get(params.textDocument.uri);
    if (!document) return null;

    const offset = document.offsetAt(params.position);
    const docText = document.getText();
    let adjOffset = offset;
    if (
      adjOffset > 0 &&
      !isIdentContCode(docText.charCodeAt(adjOffset)) &&
      isIdentContCode(docText.charCodeAt(adjOffset - 1))
    ) {
      adjOffset--;
    }
    const wordInfo = extractWordAtOffset(docText, adjOffset);
    const oldName = wordInfo.token;

    const openDocs: ThreadDocumentLike[] =
      typeof documents.all === "function" ? Array.from(documents.all()) : [document];
    if (!openDocs.some((d) => d.uri === document.uri)) {
      openDocs.push(document);
    }
    const workspaceRootDocs: ThreadDocumentLike[] = [];
    for (const [tUri, tEntry] of documentTrees.entries()) {
      if (tEntry?.text) workspaceRootDocs.push({ uri: tUri, text: tEntry.text });
    }

    const mergeThreadEdits = (targetChanges: NonNullable<WorkspaceEdit["changes"]>) => {
      if (!oldName || /^\d+$/.test(oldName)) return targetChanges;
      const threadEdits = collectThreadRenameEdits(
        oldName,
        params.newName,
        params.textDocument.uri,
        openDocs,
        workspaceRootDocs,
      );
      for (const [tUri, edits] of Object.entries(threadEdits)) {
        if (!targetChanges[tUri]) targetChanges[tUri] = [];
        const existing = new Set(
          targetChanges[tUri]!.map(
            (e) => `${e.range.start.line}:${e.range.start.character}:${e.range.end.line}:${e.range.end.character}`,
          ),
        );
        for (const ed of edits) {
          const k = `${ed.range.start.line}:${ed.range.start.character}:${ed.range.end.line}:${ed.range.end.character}`;
          if (!existing.has(k)) {
            existing.add(k);
            targetChanges[tUri]!.push(ed);
          }
        }
      }
      return targetChanges;
    };

    const { globalLanguageRegistry } = await import("../registry/LanguageRegistry.js");
    const renamePlugin = globalLanguageRegistry.getPluginForUri(params.textDocument.uri, docText);
    if (renamePlugin?.customHandlers?.rename) {
      const customRename = await renamePlugin.customHandlers.rename(document, params.position, params.newName);
      if (customRename) {
        if (!customRename.changes) customRename.changes = {};
        mergeThreadEdits(customRename.changes);
        return customRename;
      }
    }

    const isSysML2 = /\.(sysml|sysml2|kerml)$/i.test(params.textDocument.uri);
    let unifiedIndex: WorkspaceSymbolIndexLike | null | undefined = null;
    if (renamePlugin?.id && renamePlugin.id !== "modelica" && !isSysML2) {
      const pluginWsIdx =
        (renamePlugin.workspaceIndex as WorkspaceIndexSourceLike | undefined) ??
        workspaceManager?.getWorkspaceIndex?.(renamePlugin.id);
      if (pluginWsIdx) {
        unifiedIndex =
          typeof pluginWsIdx.getIndexAsync === "function"
            ? await pluginWsIdx.getIndexAsync()
            : typeof pluginWsIdx.getIndex === "function"
              ? pluginWsIdx.getIndex()
              : (pluginWsIdx as WorkspaceSymbolIndexLike);
      }
    }
    if (!unifiedIndex) {
      unifiedIndex = isSysML2 ? await getUnifiedIndex(true) : await getUnifiedIndex(false);
    }

    let targetEntry: SymbolEntryLike | null = null;
    if (unifiedIndex?.symbols) {
      for (const entry of unifiedIndex.symbols.values()) {
        const eStart = entry.startOffset;
        const eEnd = entry.endOffset;
        if (entry.resourceId === params.textDocument.uri && eStart <= offset && offset < eEnd) {
          const targetStart = targetEntry ? targetEntry.startOffset : 0;
          const targetEnd = targetEntry ? targetEntry.endOffset : 0;
          if (!targetEntry || eEnd - eStart < targetEnd - targetStart) {
            targetEntry = entry;
          }
        }
      }
    }

    const changes: NonNullable<WorkspaceEdit["changes"]> = {};
    const seen = new Set<string>();
    const isNonIdentifierUri = (u: string) => /\.(step|stp|p21|raw|dyr|seq|reqif|reqifz|qif|xml)$/i.test(u);

    const addEdit = (uri: string, startOffset: number, endOffset: number) => {
      if (uri !== params.textDocument.uri && isNonIdentifierUri(uri)) {
        return;
      }
      let text = documents.get(uri)?.getText();
      if (!text) {
        const cached = documentTrees.get(uri);
        if (cached) text = cached.text;
      }
      if (!text) return;

      const dummyDoc = TextDocument.create(uri, "temp", 1, text);
      const start = dummyDoc.positionAt(startOffset);
      const end = dummyDoc.positionAt(endOffset);
      const key = `${uri}:${start.line}:${start.character}`;

      if (!seen.has(key)) {
        seen.add(key);
        if (!changes[uri]) changes[uri] = [];
        changes[uri].push({
          range: { start, end },
          newText: params.newName,
        });
      }
    };

    if (unifiedIndex && targetEntry) {
      let declarationIds: number[] = [];
      if (isDecl(targetEntry)) {
        declarationIds = [targetEntry.id];
      } else {
        const decls = resolveRef(targetEntry, unifiedIndex);
        declarationIds = decls.map((d) => d.id);
      }

      for (const declId of declarationIds) {
        // Include declaration
        const declEntry = unifiedIndex.symbols.get(declId);
        if (declEntry && declEntry.resourceId && declEntry.name && !declEntry.name.startsWith("#")) {
          const declTree = documentTrees.get(declEntry.resourceId)?.tree;
          const cstSpan = resolveCstNameSpan(declEntry as Parameters<typeof resolveCstNameSpan>[0], declTree);
          if (cstSpan) {
            addEdit(declEntry.resourceId, cstSpan.startOffset, cstSpan.endOffset);
          }
        }
        // Include references
        const refs = findRefs(declId, unifiedIndex);
        for (const ref of refs) {
          if (ref.resourceId) {
            addEdit(ref.resourceId, ref.startOffset, ref.endOffset);
          }
        }
      }
    } else if (oldName && !/^\d+$/.test(oldName) && wordInfo.start <= offset && offset <= wordInfo.end) {
      // Fallback for unindexed languages (e.g. `.scad` or `.threads`): use plugin references or local identifier scan
      const pluginRefs = renamePlugin?.customHandlers?.references?.(offset, docText, params.textDocument.uri);
      if (Array.isArray(pluginRefs) && pluginRefs.length > 0) {
        for (const refLoc of pluginRefs) {
          const rUri = refLoc.uri || params.textDocument.uri;
          if (!changes[rUri]) changes[rUri] = [];
          const key = `${rUri}:${refLoc.range.start.line}:${refLoc.range.start.character}`;
          if (!seen.has(key)) {
            seen.add(key);
            changes[rUri]!.push({ range: refLoc.range, newText: params.newName });
          }
        }
      } else if (!params.textDocument.uri.toLowerCase().endsWith(".threads")) {
        // Scan non-comment, non-string whole-word identifier occurrences in current document
        let inString: string | null = null;
        let i = 0;
        while (i < docText.length) {
          const ch = docText[i]!;
          if (inString) {
            if (ch === "\\" && i + 1 < docText.length) {
              i += 2;
              continue;
            }
            if (ch === inString) inString = null;
            i++;
            continue;
          }
          if (ch === '"' || ch === "'") {
            inString = ch;
            i++;
            continue;
          }
          if (ch === "/" && docText[i + 1] === "/") {
            while (i < docText.length && docText[i] !== "\n") i++;
            continue;
          }
          if (ch === "/" && docText[i + 1] === "*") {
            i += 2;
            while (i < docText.length && !(docText[i] === "*" && docText[i + 1] === "/")) i++;
            i += 2;
            continue;
          }
          if (isIdentStartCode(ch.charCodeAt(0))) {
            const ident = readIdentAt(docText, i);
            if (ident) {
              if (ident.token === oldName) {
                addEdit(params.textDocument.uri, i, ident.next);
              }
              i = ident.next;
              continue;
            }
          }
          i++;
        }
      }
    }

    mergeThreadEdits(changes);
    return Object.keys(changes).length > 0 ? { changes } : null;
  });

  connection.onCodeAction(async (params) => {
    const actions: CodeAction[] = [];
    const document = documents.get(params.textDocument.uri);
    if (!document) return actions;

    const requestedKinds = params.context.only;
    const isKindAllowed = (kind: string | undefined): boolean => {
      if (!requestedKinds || requestedKinds.length === 0) return true;
      if (!kind) return false;
      return requestedKinds.some((req) => kind === req || kind.startsWith(`${req}.`));
    };

    const docUri = params.textDocument.uri;
    const docText = document.getText();
    const docLines = splitLines(docText);
    const cursorRow = params.range.start.line;
    const cursorLine = docLines[cursorRow] ?? "";

    // BFO/IOF Claim Overlay QuickFix CodeActions
    if (isKindAllowed(CodeActionKind.QuickFix)) {
      for (const diag of params.context.diagnostics) {
        if (diag.source === "modelscript-claims") {
          const sourceUri = diag.relatedInformation?.[0]?.location.uri;
          actions.push({
            title: sourceUri ? `Open '${sourceUri}' in Document Claim Overlay` : "Open Document Claim Overlay",
            kind: CodeActionKind.QuickFix,
            diagnostics: [diag],
            command: {
              title: "Open Document Claim Overlay",
              command: "modelscript.openClaimOverlay",
              arguments: sourceUri ? [sourceUri] : [],
            },
          });
        }
      }
    }

    // Synced External ALM CodeActions (Open in ALM Web UI, Sync remote)
    if (isKindAllowed(CodeActionKind.Source)) {
      actions.push(...getAlmCodeActions(docText, cursorRow, docUri));
    }

    // Declaration-level CodeActions (CST-first, with zero-regex line header fallback)
    const allowDeclarations = isKindAllowed(CodeActionKind.Source) || isKindAllowed(CodeActionKind.Refactor);
    if (allowDeclarations && /\.(sysml|kerml)$/i.test(docUri)) {
      const decl = resolveSysmlDeclOnLine(documentTrees.get(docUri)?.tree, cursorRow, cursorLine);
      if (decl.kind === "part") {
        const partName = decl.name;
        actions.push(
          {
            title: `Verify Contracts & Hierarchy for '${partName}'`,
            kind: CodeActionKind.Source,
            command: {
              title: "Verify Contracts & Hierarchy",
              command: "modelscript.openContractExplorer",
              arguments: [docUri, partName],
            },
          },
          {
            title: `Scaffold Multi-Domain Models (SCAD + Modelica + FEA) for '${partName}'`,
            kind: CodeActionKind.RefactorRewrite,
            command: {
              title: "Scaffold Multi-Domain (SCAD + MO + FEA)",
              command: "modelscript.scaffoldMultiDomain",
              arguments: [docUri, partName],
            },
          },
          {
            title: `Project '${partName}' to Target Engineering Domain...`,
            kind: CodeActionKind.Refactor,
            command: {
              title: "Project Model to Target Engineering Domain",
              command: "modelscript.projectModel",
              arguments: [docUri, partName],
            },
          },
        );
      }

      if (decl.kind === "requirement") {
        const reqName = decl.name;
        actions.push({
          title: `Verify Formal Requirement Contract '${reqName}'`,
          kind: CodeActionKind.Source,
          command: {
            title: `Verify Formal Requirement Contract: ${reqName}`,
            command: "modelscript.runReachabilityFlowpipe",
            arguments: [docUri],
          },
        });
      }

      if (decl.kind === "action") {
        const actName = decl.name;
        actions.push(
          {
            title: `Run Formal MC/DC Coverage Tests for '${actName}'`,
            kind: CodeActionKind.Source,
            command: {
              title: "Run Formal MC/DC Tests",
              command: "modelscript.runMcdcTests",
              arguments: [docUri, actName],
            },
          },
          {
            title: `Decompose State/Decision Regions for '${actName}'`,
            kind: CodeActionKind.Source,
            command: {
              title: "Decompose Regions",
              command: "modelscript.decomposeRegions",
              arguments: [docUri, actName],
            },
          },
        );
      }
    } else if (allowDeclarations && /\.mo$/i.test(docUri)) {
      const className = resolveModelicaClassOnLine(documentTrees.get(docUri)?.tree, cursorRow, cursorLine);
      if (className) {
        actions.push(
          {
            title: `Open Interactive Diagram for '${className}'`,
            kind: CodeActionKind.Source,
            command: {
              title: "Open Interactive Diagram",
              command: "modelscript.openDiagram",
              arguments: [docUri],
            },
          },
          {
            title: `Project '${className}' to Target Engineering Domain...`,
            kind: CodeActionKind.Refactor,
            command: {
              title: "Project Model to Target Engineering Domain",
              command: "modelscript.projectModel",
              arguments: [docUri, className],
            },
          },
        );
      }
    }

    const actionPlugin = globalLanguageRegistry.getPluginForUri(params.textDocument.uri, document.getText());
    if (actionPlugin?.customHandlers?.codeActions) {
      const pluginActions = actionPlugin.customHandlers.codeActions(document, params.range, params.context.diagnostics);
      if (Array.isArray(pluginActions)) {
        for (const fix of pluginActions) {
          const action: CodeAction = {
            title: fix.title,
            kind: fix.kind ?? CodeActionKind.QuickFix,
            ...(fix.diagnostics ? { diagnostics: fix.diagnostics } : {}),
            ...(fix.edit ? { edit: fix.edit } : {}),
            ...(fix.command ? { command: fix.command } : {}),
          };
          if (fix.isPreferred !== undefined) {
            action.isPreferred = fix.isPreferred;
          }
          actions.push(action);
        }
      }
    }

    if (isNativeModelScriptUri(params.textDocument.uri)) {
      const contractActions = await getNativeContractCodeActions(
        params.textDocument.uri,
        document.version,
        document.getText(),
        params.range,
      );
      for (const act of contractActions) {
        actions.push(act);
      }
    }

    type LspRange = { start: { line: number; character: number }; end: { line: number; character: number } };
    type DigitalThreadDiagData = {
      simplexConsensus?: unknown;
      sourceValue?: unknown;
      unit?: string;
      elementName?: string;
      threadId?: string;
      slot?: string;
      sourceDomain?: string;
      targetUri?: string;
      targetLine?: number;
      startOffset?: number;
      endOffset?: number;
      newText?: unknown;
      description?: string;
      suggestedEdits?: Array<{
        uri?: string;
        line?: number;
        startOffset?: number;
        endOffset?: number;
        newText: string;
        description?: string;
      }>;
      revertEdit?: {
        uri?: string;
        fileName?: string;
        line?: number;
        startOffset?: number;
        endOffset?: number;
        newText: string;
        description?: string;
      };
      promoteEdit?: {
        uri?: string;
        fileName?: string;
        line?: number;
        direction?: "->" | "<-" | "<->";
        rawText?: string;
      };
    };
    const batchDriftEdits: Array<{ range: LspRange; newText: string }> = [];
    const batchDriftDiags: typeof params.context.diagnostics = [];

    for (const diagnostic of params.context.diagnostics) {
      // ── Digital Thread Quick-Fixes ──────────────────────────────────
      if (diagnostic.source === "modelscript-digital-thread") {
        const text = document.getText();
        const startOffset = document.offsetAt(diagnostic.range.start);
        const endOffset = document.offsetAt(diagnostic.range.end);
        const termText = text.substring(startOffset, endOffset).trim();

        const data = diagnostic.data as DigitalThreadDiagData | undefined;
        const consensus = data?.simplexConsensus;
        const sourceVal = data?.sourceValue;
        const unit = data?.unit ? ` ${data.unit}` : "";
        const elemName = data?.elementName || termText;
        const threadId = data?.threadId;
        const slot = data?.slot;

        // Try to locate line content to construct accurate replacement
        const lineStart = document.offsetAt({ line: diagnostic.range.start.line, character: 0 });
        const lineEnd = document.offsetAt({ line: diagnostic.range.start.line + 1, character: 0 });
        const lineContent = text.substring(lineStart, lineEnd);

        const resolveCstValueRange = (
          lineIdx: number,
          colIdx: number,
          fallbackLine: string,
        ): { start: { line: number; character: number }; end: { line: number; character: number } } | null => {
          type CstNodeLike = {
            parent?: CstNodeLike | null;
            startPosition?: { row: number; column: number };
            endPosition?: { row: number; column: number };
            childCount?: number;
            children?: CstNodeLike[];
            child?: (i: number) => CstNodeLike | null;
            text?: string;
          };
          const docRoot = documentTrees.get(params.textDocument.uri)?.tree?.rootNode as
            | (CstNodeLike & { descendantForPosition?: (pos: { row: number; column: number }) => CstNodeLike | null })
            | undefined;
          if (docRoot && typeof docRoot.descendantForPosition === "function") {
            let cur: CstNodeLike | null = docRoot.descendantForPosition({ row: lineIdx, column: colIdx });
            while (cur?.parent && cur.parent.startPosition?.row === lineIdx) {
              cur = cur.parent;
            }
            if (cur) {
              const leaves: CstNodeLike[] = [];
              const collect = (n: CstNodeLike) => {
                const cnt = typeof n.childCount === "number" ? n.childCount : (n.children?.length ?? 0);
                if (cnt === 0) {
                  leaves.push(n);
                } else {
                  for (let i = 0; i < cnt; i++) {
                    const ch = typeof n.child === "function" ? n.child(i) : n.children?.[i];
                    if (ch) collect(ch);
                  }
                }
              };
              collect(cur);
              let seenOp = false;
              for (const leaf of leaves) {
                const txt = String(leaf.text ?? "").trim();
                if (!seenOp) {
                  if (txt === "=" || txt === ":=" || txt === "::=") seenOp = true;
                  continue;
                }
                if (txt === "-" || txt === "+") continue;
                if (/^\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(txt) && leaf.startPosition && leaf.endPosition) {
                  return {
                    start: { line: leaf.startPosition.row, character: leaf.startPosition.column },
                    end: { line: leaf.endPosition.row, character: leaf.endPosition.column },
                  };
                }
              }
            }
          }
          const fallbackSpan = findAssignedNumberInLine(fallbackLine);
          return fallbackSpan
            ? {
                start: { line: lineIdx, character: fallbackSpan.start },
                end: { line: lineIdx, character: fallbackSpan.end },
              }
            : null;
        };

        // 1. SMT Physics-Simplex Consensus QuickFix
        if (consensus !== undefined) {
          let newRange = diagnostic.range;
          const newText = `${consensus}`;
          const cstValRange = resolveCstValueRange(
            diagnostic.range.start.line,
            diagnostic.range.start.character,
            lineContent,
          );
          if (cstValRange) {
            newRange = cstValRange;
          }

          actions.push({
            title: `Reconcile '${elemName}' with SMT Physics-Simplex consensus (${consensus}${unit})`,
            kind: CodeActionKind.QuickFix,
            isPreferred: true,
            diagnostics: [diagnostic],
            edit: {
              changes: {
                [params.textDocument.uri]: [
                  {
                    range: newRange,
                    newText,
                  },
                ],
              },
            },
          });
        }

        // 2. Accept Source Value QuickFix
        if (sourceVal !== undefined && data?.sourceDomain) {
          let newRange = diagnostic.range;
          const newText = `${sourceVal}`;
          const cstValRange = resolveCstValueRange(
            diagnostic.range.start.line,
            diagnostic.range.start.character,
            lineContent,
          );
          if (cstValRange) {
            newRange = cstValRange;
          }

          actions.push({
            title: `Accept '${elemName}' from ${data.sourceDomain.toUpperCase()} source (${sourceVal}${unit})`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: {
              changes: {
                [params.textDocument.uri]: [
                  {
                    range: newRange,
                    newText,
                  },
                ],
              },
            },
          });
        }

        const readTargetUriText = (
          uri: string,
        ): { targetDoc: TextDocument | undefined; targetText: string | undefined } => {
          const targetDoc = documents.get(uri);
          let targetText = targetDoc?.getText();
          if (targetText === undefined && /^file:\/\//i.test(uri) && typeof process !== "undefined") {
            try {
              const procBuiltin = process as unknown as {
                getBuiltinModule?: (id: string) => Record<string, (...a: string[]) => unknown>;
              };
              const nodeFs = procBuiltin.getBuiltinModule?.("node:fs") as
                { existsSync: (p: string) => boolean; readFileSync: (p: string, enc: string) => string } | undefined;
              const nodeUrl = procBuiltin.getBuiltinModule?.("node:url") as
                { fileURLToPath: (u: string) => string } | undefined;
              if (nodeFs && nodeUrl) {
                const fsPath = nodeUrl.fileURLToPath(uri);
                if (nodeFs.existsSync(fsPath)) {
                  targetText = nodeFs.readFileSync(fsPath, "utf-8");
                }
              }
            } catch {
              // Ignore unreadable external URI
            }
          }
          return { targetDoc, targetText };
        };

        const resolveNumericEditRange = (se: {
          uri: string;
          line?: number | undefined;
          startOffset?: number | undefined;
          endOffset?: number | undefined;
          newText: string;
        }): LspRange | undefined => {
          const { targetDoc, targetText } = readTargetUriText(se.uri);
          if (targetDoc && se.startOffset !== undefined && se.endOffset !== undefined) {
            return {
              start: targetDoc.positionAt(se.startOffset),
              end: targetDoc.positionAt(se.endOffset),
            };
          }
          if (targetText !== undefined && se.startOffset !== undefined && se.endOffset !== undefined) {
            const offsetToPos = (txt: string, utf16Off: number) => {
              const clamped = Math.max(0, Math.min(utf16Off, txt.length));
              const sub = txt.slice(0, clamped);
              const lines = splitLines(sub);
              return { line: lines.length - 1, character: lines[lines.length - 1]!.length };
            };
            return {
              start: offsetToPos(targetText, se.startOffset),
              end: offsetToPos(targetText, se.endOffset),
            };
          }
          if (targetText !== undefined) {
            const zeroLine = Math.max(0, (se.line ?? 1) - 1);
            const targetRoot = documentTrees.get(se.uri)?.tree?.rootNode;
            const targetLines = splitLines(targetText);
            const lText = targetLines[zeroLine] ?? "";
            if (targetRoot) {
              const tDoc = targetDoc ?? TextDocument.create(se.uri, "temp", 1, targetText);
              const tLineStart = tDoc.offsetAt({ line: zeroLine, character: 0 });
              const tLineEnd = tDoc.offsetAt({ line: zeroLine + 1, character: 0 });
              const cstNumNode = findAssignedNumericNodeInCst(targetRoot, tLineStart, tLineEnd, zeroLine, {
                allowSign: true,
              });
              if (cstNumNode) {
                const patched = patchCstNodeValue(cstNumNode, se.newText, tDoc);
                if (patched) {
                  return patched.range;
                }
              }
            }
            const mVal = findAssignedNumberInLine(lText, { allowSign: true, allowExponent: true });
            if (mVal) {
              return {
                start: { line: zeroLine, character: mVal.start },
                end: { line: zeroLine, character: mVal.end },
              };
            }
          }
          return undefined;
        };

        const findArrowEditRange = (
          uri: string,
          line: number,
          direction: "->" | "<-",
          rawText?: string,
        ): LspRange | undefined => {
          const { targetText } = readTargetUriText(uri);
          if (targetText === undefined) return undefined;
          const zeroLine = Math.max(0, line - 1);
          const lText = splitLines(targetText)[zeroLine];
          if (lText === undefined) return undefined;

          const findStandaloneArrow = (startFrom: number): number => {
            let pos = Math.max(0, startFrom);
            while (pos <= lText.length - direction.length) {
              const idx = lText.indexOf(direction, pos);
              if (idx < 0) return -1;
              if (direction === "->" && idx > 0 && lText[idx - 1] === "<") {
                pos = idx + direction.length;
                continue;
              }
              if (direction === "<-" && lText[idx + 2] === ">") {
                pos = idx + direction.length;
                continue;
              }
              return idx;
            }
            return -1;
          };

          const quotedMatch = rawText ? /\("([^"]+)"\)$/.exec(rawText) : null;
          const hintIdx = quotedMatch?.[1] ? lText.indexOf(quotedMatch[1]) : -1;
          const arrowIdx = hintIdx >= 0 ? findStandaloneArrow(hintIdx) : findStandaloneArrow(0);
          if (arrowIdx < 0) return undefined;
          return {
            start: { line: zeroLine, character: arrowIdx },
            end: { line: zeroLine, character: arrowIdx + direction.length },
          };
        };

        // 2a. Tailored Quick-Fixes for POLYGLOT_THREAD_DERIVED_EDIT (revert derived edit or promote to <->)
        let handledDerivedEdit = false;
        if (diagnostic.code === "POLYGLOT_THREAD_DERIVED_EDIT") {
          const revertEdit = data?.revertEdit;
          if (revertEdit?.uri && revertEdit.newText !== undefined) {
            const revertNewText = String(revertEdit.newText);
            const revertRange = resolveNumericEditRange({
              uri: revertEdit.uri,
              line: revertEdit.line,
              startOffset: revertEdit.startOffset,
              endOffset: revertEdit.endOffset,
              newText: revertNewText,
            });
            if (revertRange) {
              actions.push({
                title: String(revertEdit.description || "Revert derived value to match authoritative source"),
                kind: CodeActionKind.QuickFix,
                isPreferred: true,
                diagnostics: [diagnostic],
                edit: {
                  changes: {
                    [revertEdit.uri]: [{ range: revertRange, newText: revertNewText }],
                  },
                },
              });
              handledDerivedEdit = true;
            }
          }

          const promoteEdit = data?.promoteEdit;
          if (
            promoteEdit?.uri &&
            typeof promoteEdit.line === "number" &&
            (promoteEdit.direction === "->" || promoteEdit.direction === "<-")
          ) {
            const arrowRange = findArrowEditRange(
              promoteEdit.uri,
              promoteEdit.line,
              promoteEdit.direction,
              promoteEdit.rawText,
            );
            if (arrowRange) {
              actions.push({
                title: "Promote digital thread link to bidirectional (<->)",
                kind: CodeActionKind.QuickFix,
                diagnostics: [diagnostic],
                edit: {
                  changes: {
                    [promoteEdit.uri]: [{ range: arrowRange, newText: "<->" }],
                  },
                },
              });
              handledDerivedEdit = true;
            }
          }
        }

        // 2b. Polyglot Digital Thread Generic Drift QuickFix (POLYGLOT_THREAD_DRIFT / suggestedEdits)
        if (
          !handledDerivedEdit &&
          (diagnostic.code === "POLYGLOT_THREAD_DRIFT" ||
            diagnostic.code === "POLYGLOT_THREAD_DERIVED_EDIT" ||
            diagnostic.code === "POLYGLOT_THREAD_CYCLE" ||
            diagnostic.code === "POLYGLOT_THREAD_CONFLICTING_DRIVERS" ||
            data?.targetUri ||
            Array.isArray(data?.suggestedEdits)) &&
          (Array.isArray(data?.suggestedEdits) || (data?.targetUri && data?.newText !== undefined))
        ) {
          const editsList =
            Array.isArray(data?.suggestedEdits) && data.suggestedEdits.length > 0
              ? data.suggestedEdits
              : [
                  {
                    uri: data?.targetUri,
                    line: data?.targetLine,
                    startOffset: data?.startOffset,
                    endOffset: data?.endOffset,
                    newText: String(data?.newText),
                    description: data?.description,
                  },
                ];
          const wsChanges: Record<string, Array<{ range: LspRange; newText: string }>> = {};
          for (const se of editsList) {
            if (!se.uri) continue;
            const editRange = resolveNumericEditRange({
              uri: se.uri,
              line: se.line,
              startOffset: se.startOffset,
              endOffset: se.endOffset,
              newText: se.newText,
            });
            if (editRange) {
              wsChanges[se.uri] ??= [];
              wsChanges[se.uri]!.push({ range: editRange, newText: se.newText });
            }
          }
          if (Object.keys(wsChanges).length > 0) {
            actions.push({
              title: editsList[0]?.description || `Sync '${elemName}' across polyglot digital thread`,
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              diagnostics: [diagnostic],
              edit: { changes: wsChanges },
            });
          }
        }

        // 3. Open in Digital Thread Explorer Command
        if (threadId !== undefined) {
          actions.push({
            title: `Open Thread #${threadId} in Digital Thread Explorer`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            command: {
              title: "Open in Digital Thread Explorer",
              command: "modelscript.openDigitalThread",
              arguments: [{ threadId, slot }],
            },
          });
        }

        continue;
      }

      // ── Reasoner & Verification QuickFixes (M4101, M4102, M5101, M5102, M5103, M5104) ──
      const isReasonerDiag =
        diagnostic.source?.includes("reasoner") ||
        diagnostic.source?.includes("drift-checker") ||
        diagnostic.source === "modelscript-prover" ||
        diagnostic.code === "M4101" ||
        diagnostic.code === "M4102" ||
        diagnostic.code === "M5101" ||
        diagnostic.code === "M5102" ||
        diagnostic.code === "M5103" ||
        diagnostic.code === "M5104" ||
        diagnostic.code === "S5020" ||
        diagnostic.code === "S5021" ||
        diagnostic.code === "division_by_zero" ||
        diagnostic.code === "div_by_zero" ||
        diagnostic.code === "math_domain" ||
        diagnostic.code === "min_bound_violation" ||
        diagnostic.code === "max_bound_violation";

      if (isReasonerDiag) {
        const text = document.getText();
        const lineStart = document.offsetAt({ line: diagnostic.range.start.line, character: 0 });
        const lineEnd = document.offsetAt({ line: diagnostic.range.start.line + 1, character: 0 });
        const lineContent = text.substring(lineStart, lineEnd);
        const data = diagnostic.data as ReasonerDiagnosticData | undefined;
        const docRoot = documentTrees.get(params.textDocument.uri)?.tree?.rootNode;
        const diagStartOffset = document.offsetAt(diagnostic.range.start);
        const diagEndOffset = document.offsetAt(diagnostic.range.end);
        const cstAssignedNumNode = findAssignedNumericNodeInCst(
          docRoot,
          diagStartOffset,
          diagEndOffset,
          diagnostic.range.start.line,
          { allowSingleColon: true },
        );
        const numMatch = cstAssignedNumNode
          ? undefined
          : findAssignedNumberInLine(lineContent, { allowSingleColon: true });
        const buildAssignedValueEdit = (replacement: string): QuickFixEdit | null => {
          if (cstAssignedNumNode) {
            const patched = patchCstNodeValue(cstAssignedNumNode, replacement, document);
            if (patched) return patched;
          }
          if (numMatch) {
            return {
              range: {
                start: { line: diagnostic.range.start.line, character: numMatch.start },
                end: { line: diagnostic.range.start.line, character: numMatch.end },
              },
              newText: replacement,
            };
          }
          return null;
        };

        // 0. Cross-Language Parameter Drift QuickFix (M5104)
        if (diagnostic.code === "M5104" || diagnostic.source?.includes("drift-checker")) {
          const suggestedVal = data?.suggestedValue;
          const currentVal = data?.currentValue;
          const paramName = data?.param || "parameter";
          const counterpartLang = (data?.counterpartLang || "counterpart").toUpperCase();

          if (suggestedVal !== undefined) {
            let newRange = diagnostic.range;
            let newText = `${suggestedVal}`;

            const cstCandidates = collectNumericNodesInCstLine(
              docRoot,
              diagStartOffset,
              diagEndOffset,
              diagnostic.range.start.line,
            );
            const bestCstNode = selectBestDriftNumericNode(lineContent, cstCandidates, currentVal);
            const patchedLocal = bestCstNode ? patchCstNodeValue(bestCstNode.node, newText, document) : null;

            if (patchedLocal) {
              newRange = patchedLocal.range;
              newText = patchedLocal.newText;
            } else {
              const matches = scanNumericTokensInLine(lineContent);
              const bestMatch = selectBestDriftNumericSpan(lineContent, matches, currentVal);

              if (bestMatch) {
                newRange = {
                  start: { line: diagnostic.range.start.line, character: bestMatch.start },
                  end: { line: diagnostic.range.start.line, character: bestMatch.end },
                };
              }
            }

            batchDriftEdits.push({ range: newRange, newText });
            batchDriftDiags.push(diagnostic);

            actions.push({
              title: `Synchronize '${paramName}' to ${suggestedVal} (Matches ${counterpartLang})`,
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              diagnostics: [diagnostic],
              edit: {
                changes: {
                  [params.textDocument.uri]: [
                    {
                      range: newRange,
                      newText,
                    },
                  ],
                },
              },
            });

            // Reverse synchronization: propagate local value to counterpart document
            const counterpartUri = data?.counterpartUri;
            if (counterpartUri && currentVal !== undefined) {
              const counterpartDoc = documents.get(counterpartUri);
              const counterpartText = counterpartDoc?.getText() ?? documentTrees.get(counterpartUri)?.text;
              const counterpartFile = uriBasename(counterpartUri);

              let cRange = data.counterpartRange;
              if (counterpartText && cRange) {
                const cDoc = counterpartDoc || TextDocument.create(counterpartUri, "temp", 1, counterpartText);
                const cLineStart = cDoc.offsetAt({ line: cRange.start.line, character: 0 });
                const cLineEnd = cDoc.offsetAt({ line: cRange.start.line + 1, character: 0 });
                const cLineContent = counterpartText.substring(cLineStart, cLineEnd);
                const cRoot = documentTrees.get(counterpartUri)?.tree?.rootNode;
                const cStartOff = cDoc.offsetAt(cRange.start);
                const cEndOff = cDoc.offsetAt(cRange.end);
                let cNewText = `${currentVal}`;

                const targetSuggested =
                  typeof suggestedVal === "number"
                    ? suggestedVal
                    : Number.isFinite(Number(suggestedVal))
                      ? Number(suggestedVal)
                      : undefined;
                const cCstCandidates = collectNumericNodesInCstLine(cRoot, cStartOff, cEndOff, cRange.start.line);
                const cBestNode = selectBestDriftNumericNode(cLineContent, cCstCandidates, targetSuggested);
                const patchedCounterpart = cBestNode ? patchCstNodeValue(cBestNode.node, cNewText, cDoc) : null;

                if (patchedCounterpart) {
                  cRange = patchedCounterpart.range;
                  cNewText = patchedCounterpart.newText;
                } else {
                  const cMatches = scanNumericTokensInLine(cLineContent);
                  const cBestMatch = selectBestDriftNumericSpan(cLineContent, cMatches, targetSuggested);

                  if (cBestMatch) {
                    cRange = {
                      start: { line: cRange.start.line, character: cBestMatch.start },
                      end: { line: cRange.start.line, character: cBestMatch.end },
                    };
                  }
                }

                actions.push({
                  title: `Propagate local '${paramName}' (${currentVal}) to ${counterpartLang} in '${counterpartFile}'`,
                  kind: CodeActionKind.QuickFix,
                  diagnostics: [diagnostic],
                  edit: {
                    changes: {
                      [counterpartUri]: [
                        {
                          range: cRange,
                          newText: cNewText,
                        },
                      ],
                    },
                  },
                });
              }
            }
          }
          continue;
        }

        // 1. Parameter Boundary Relaxation QuickFix (Derived from MCS or numeric literal on line)
        if (
          diagnostic.code === "M4101" ||
          diagnostic.code === "M4102" ||
          (diagnostic.source?.includes("reasoner") && !diagnostic.code?.toString().startsWith("M5"))
        ) {
          const suggestedVal = data?.suggestedValue;
          const relaxEdit = suggestedVal !== undefined ? buildAssignedValueEdit(`${suggestedVal}`) : null;
          if (suggestedVal !== undefined && relaxEdit) {
            actions.push({
              title: `Relax boundary parameter to ${suggestedVal} (Restores consistency)`,
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              diagnostics: [diagnostic],
              edit: {
                changes: {
                  [params.textDocument.uri]: [relaxEdit],
                },
              },
            });
          }
        }

        // 2. Abstract Interpretation Division & Math Domain Guard QuickFixes
        if (
          diagnostic.code === "M5101" ||
          diagnostic.code === "division_by_zero" ||
          diagnostic.code === "div_by_zero" ||
          diagnostic.message.includes("division by zero")
        ) {
          const cstDivisor = findDivisorIdentifierNodeInCst(
            docRoot,
            diagStartOffset,
            diagEndOffset,
            diagnostic.range.start.line,
          );
          const divisorName = cstDivisor?.name;
          const divisorEdit = cstDivisor
            ? patchCstNodeValue(cstDivisor.node, `max(1e-6, ${cstDivisor.name})`, document)
            : null;
          const fallbackDivisor = !divisorEdit ? findDivisorVariableInLine(lineContent) : undefined;
          const finalDivisorName = divisorEdit ? divisorName : fallbackDivisor?.name;
          const finalDivisorEdit: QuickFixEdit | null =
            divisorEdit ??
            (fallbackDivisor
              ? {
                  range: {
                    start: { line: diagnostic.range.start.line, character: fallbackDivisor.start },
                    end: { line: diagnostic.range.start.line, character: fallbackDivisor.end },
                  },
                  newText: `max(1e-6, ${fallbackDivisor.name})`,
                }
              : null);

          if (finalDivisorName && finalDivisorEdit) {
            const indent = lineContent.match(/^[ \t]*/)?.[0] ?? "";
            actions.push({
              title: `Guard against division by zero with 'max(1e-6, ${finalDivisorName})'`,
              kind: CodeActionKind.QuickFix,
              diagnostics: [diagnostic],
              edit: {
                changes: {
                  [params.textDocument.uri]: [finalDivisorEdit],
                },
              },
            });
            actions.push({
              title: `Insert invariant assertion 'assert(${finalDivisorName} <> 0, ...)'`,
              kind: CodeActionKind.QuickFix,
              diagnostics: [diagnostic],
              edit: {
                changes: {
                  [params.textDocument.uri]: [
                    {
                      range: {
                        start: { line: diagnostic.range.start.line, character: 0 },
                        end: { line: diagnostic.range.start.line, character: 0 },
                      },
                      newText: `${indent}assert(${finalDivisorName} <> 0, "Divisor '${finalDivisorName}' must be non-zero");\n`,
                    },
                  ],
                },
              },
            });
          }
        }

        const cstMathCall = findMathDomainCallInCst(
          docRoot,
          diagStartOffset,
          diagEndOffset,
          diagnostic.range.start.line,
        );
        if (cstMathCall || diagnostic.code === "math_domain" || /\b(sqrt|log|log10)\s*\(/.test(lineContent)) {
          const mathCall =
            cstMathCall ??
            (() => {
              const mathMatch = /\b(sqrt|log|log10)\s*\(\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*\)/.exec(lineContent);
              return mathMatch ? { fnName: mathMatch[1]!, argName: mathMatch[2]! } : null;
            })();
          if (mathCall) {
            const { fnName, argName } = mathCall;
            const cond = fnName === "sqrt" ? `${argName} >= 0` : `${argName} > 0`;
            const indent = lineContent.match(/^[ \t]*/)?.[0] ?? "";
            actions.push({
              title: `Insert domain assertion 'assert(${cond}, ...)' before '${fnName}(${argName})'`,
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              diagnostics: [diagnostic],
              edit: {
                changes: {
                  [params.textDocument.uri]: [
                    {
                      range: {
                        start: { line: diagnostic.range.start.line, character: 0 },
                        end: { line: diagnostic.range.start.line, character: 0 },
                      },
                      newText: `${indent}assert(${cond}, "Argument '${argName}' must satisfy ${cond} for ${fnName}()");\n`,
                    },
                  ],
                },
              },
            });
          }
        }

        // 4. Contract Refinement QuickFix (M5102)
        if (diagnostic.code === "M5102" || diagnostic.message.includes("contract")) {
          const reqLimit = data?.requiredLimit ?? data?.suggestedValue;
          const contractEdit = reqLimit !== undefined ? buildAssignedValueEdit(`${reqLimit}`) : null;
          if (reqLimit !== undefined && contractEdit) {
            actions.push({
              title: `Adjust contract to satisfy parent requirement (${reqLimit})`,
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              diagnostics: [diagnostic],
              edit: {
                changes: {
                  [params.textDocument.uri]: [contractEdit],
                },
              },
            });
          }
        }

        // 5. Reachability Boundary Enclosure QuickFix (M5103)
        if (
          diagnostic.code === "M5103" ||
          diagnostic.code === "min_bound_violation" ||
          diagnostic.code === "max_bound_violation" ||
          diagnostic.message.includes("boundary") ||
          diagnostic.message.includes("flowpipe")
        ) {
          const provenBound = data?.provenBound ?? data?.suggestedValue;
          const boundEdit = provenBound !== undefined ? buildAssignedValueEdit(`${provenBound}`) : null;
          if (provenBound !== undefined && boundEdit) {
            actions.push({
              title: `Enclose reachability flowpipe boundary (${provenBound})`,
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              diagnostics: [diagnostic],
              edit: {
                changes: {
                  [params.textDocument.uri]: [boundEdit],
                },
              },
            });
          }
        }

        // 5b. Standard Compliance Limit QuickFix (S5020 / S5021)
        if (diagnostic.code === "S5020" || diagnostic.code === "S5021") {
          const targetVal = data?.suggestedValue ?? data?.requiredLimit;
          if (typeof targetVal === "number" && Number.isFinite(targetVal)) {
            const formattedVal = Number(targetVal.toPrecision(6)).toString();
            const clauseLabel = data?.standardClause ? ` (${data.standardClause})` : "";
            const varLabel = typeof data?.varName === "string" && data.varName ? data.varName : "parameter";
            let complianceEdit = buildAssignedValueEdit(formattedVal);

            if (!complianceEdit && typeof data?.varName === "string" && data.varName.trim()) {
              const shortVar = extractLeafSymbolName(data.varName);
              const cstScalarNode = findScalarAssignmentNumericNodeInCst(docRoot, shortVar);
              if (cstScalarNode) {
                complianceEdit = patchCstNodeValue(cstScalarNode, formattedVal, document);
              }
              if (!complianceEdit) {
                const valSpan = findScalarAssignmentValue(text, shortVar);
                if (valSpan) {
                  complianceEdit = {
                    range: {
                      start: document.positionAt(valSpan.start),
                      end: document.positionAt(valSpan.end),
                    },
                    newText: formattedVal,
                  };
                }
              }
            }

            if (complianceEdit) {
              actions.push({
                title: `Update '${varLabel}' to ${formattedVal} to satisfy${clauseLabel}`,
                kind: CodeActionKind.QuickFix,
                isPreferred: true,
                diagnostics: [diagnostic],
                edit: {
                  changes: {
                    [params.textDocument.uri]: [complianceEdit],
                  },
                },
              });
            }
          }
        }

        // 6. Comment Out Conflicting Assertion QuickFix
        if (
          diagnostic.code === "M4101" ||
          diagnostic.code === "M4102" ||
          (diagnostic.source?.includes("reasoner") && !diagnostic.code?.toString().startsWith("M5"))
        ) {
          const uriLower = params.textDocument.uri.toLowerCase();
          let commentPrefix = "// ";
          if (uriLower.endsWith(".cir") || uriLower.endsWith(".sp") || uriLower.endsWith(".spice")) {
            commentPrefix = "* ";
          } else if (
            uriLower.endsWith(".py") ||
            uriLower.endsWith(".yaml") ||
            uriLower.endsWith(".yml") ||
            uriLower.endsWith(".ampl")
          ) {
            commentPrefix = "# ";
          } else if (uriLower.endsWith(".f") || uriLower.endsWith(".f90")) {
            commentPrefix = "! ";
          }

          const docLang = document.languageId?.toLowerCase();
          const authLang = data?.authoritativeLang?.toLowerCase();
          const isNonAuthoritative = Boolean(authLang && docLang && authLang !== docLang);
          const authoritySuffix = authLang
            ? isNonAuthoritative
              ? ` (aligns with authoritative ${authLang.toUpperCase()})`
              : ` (authoritative source)`
            : "";

          actions.push({
            title: `Comment out conflicting assertion (Restores local consistency)${authoritySuffix}`,
            kind: CodeActionKind.QuickFix,
            isPreferred: isNonAuthoritative,
            diagnostics: [diagnostic],
            edit: {
              changes: {
                [params.textDocument.uri]: [
                  {
                    range: {
                      start: { line: diagnostic.range.start.line, character: 0 },
                      end: { line: diagnostic.range.start.line, character: 0 },
                    },
                    newText: commentPrefix,
                  },
                ],
              },
            },
          });

          // 6b. MCS-Driven Constructive Semantic Repairs (Transducer insertion / @thread split)
          if (Array.isArray(data?.minimalConflictCore) && data.minimalConflictCore.length > 0) {
            const repairs = synthesizeSemanticRepairs({
              minimalConflictCore: data.minimalConflictCore,
              authoritativeLang: data.authoritativeLang,
              currentLang: document.languageId,
            });
            for (const rep of repairs) {
              actions.push({
                title: rep.title,
                kind: CodeActionKind.QuickFix,
                isPreferred: rep.isPreferred,
                diagnostics: [diagnostic],
                edit: {
                  changes: {
                    [params.textDocument.uri]: [
                      {
                        range: {
                          start: { line: diagnostic.range.start.line, character: 0 },
                          end: { line: diagnostic.range.start.line, character: 0 },
                        },
                        newText: `${rep.suggestedSnippet}\n`,
                      },
                    ],
                  },
                },
              });
            }
          }
        }

        continue;
      }

      // ── SysML v2 QuickFixes (S6002, S2010, S2011, S4021) ────────────
      const rawDiagCode = diagnostic.code;
      const isSysmlDocOrDiag =
        /\.(?:sysml|sysml2|kerml|sysmlx|sys2)$/i.test(docUri) ||
        document.languageId === "sysml2" ||
        document.languageId === "sysml" ||
        document.languageId === "kerml" ||
        (typeof rawDiagCode === "string" && /^S\d{4}$/i.test(rawDiagCode.trim())) ||
        Boolean(diagnostic.source?.toLowerCase().includes("sysml"));

      if (isSysmlDocOrDiag) {
        const normSysmlCode =
          typeof rawDiagCode === "number"
            ? `S${rawDiagCode}`
            : typeof rawDiagCode === "string"
              ? /^\d{4}$/.test(rawDiagCode.trim())
                ? `S${rawDiagCode.trim()}`
                : rawDiagCode.trim().toUpperCase()
              : "";

        // 1. S6002 (requirement-decomposition-gap): Insert synthesized Craig interpolant constraint
        if (normSysmlCode === "S6002") {
          const reqConstraintMatch = /require\s+constraint\s*\{\s*([^}]+?)\s*\}/i.exec(diagnostic.message);
          const interpMatch = !reqConstraintMatch ? /interpolant[^:]*:\s*([^)\]]+)/i.exec(diagnostic.message) : null;
          const violatingMatch =
            !reqConstraintMatch && !interpMatch ? /violating\s+'([^']+)'/i.exec(diagnostic.message) : null;

          let synthExpr = reqConstraintMatch?.[1]?.trim();
          if (!synthExpr && interpMatch?.[1]) {
            const rawInterp = interpMatch[1]
              .trim()
              .replace(/[.;]+$/, "")
              .trim();
            const nestedReq = /^require\s+constraint\s*\{\s*([^}]+?)\s*\}$/i.exec(rawInterp);
            synthExpr = nestedReq?.[1]?.trim() ?? rawInterp;
          }
          if (!synthExpr && violatingMatch?.[1]) {
            synthExpr = violatingMatch[1].trim();
          }

          if (synthExpr) {
            const docTreeRoot = documentTrees.get(docUri)?.tree?.rootNode;
            const loc = findRequirementBlockInsertLocation(docText, docLines, document, diagnostic.range, docTreeRoot);
            if (loc) {
              actions.push({
                title: "Insert synthesized Craig interpolant constraint",
                kind: CodeActionKind.QuickFix,
                isPreferred: true,
                diagnostics: [diagnostic],
                edit: {
                  changes: {
                    [docUri]: [
                      {
                        range: { start: loc.insertPos, end: loc.insertPos },
                        newText: `${loc.indent}require constraint { ${synthExpr} }\n`,
                      },
                    ],
                  },
                },
              });
            }
          }
          continue;
        }

        // 1b. S7025 (formal-contract-repair-suggestion): Insert synthesized CEGIS assumption into requirement
        if (normSysmlCode === "S7025") {
          const dataAssumption = (diagnostic.data as { suggestedAssumption?: unknown } | undefined)
            ?.suggestedAssumption;
          const addMatch = /\badd\s+'((?:assume\s+constraint\s*\{[^}]+\}|assume\s+[^']+))'/i.exec(diagnostic.message);
          const assumeBlockMatch = !addMatch
            ? /(assume\s+constraint\s*\{\s*[^}]+\s*\})/i.exec(diagnostic.message)
            : null;
          const assumeBareMatch =
            !addMatch && !assumeBlockMatch ? /\b(assume\s+[^';.]+?)(?='|$|\s*\(|\.)/i.exec(diagnostic.message) : null;

          const synthAssumption = (
            typeof dataAssumption === "string" && dataAssumption.trim()
              ? dataAssumption
              : (addMatch?.[1] ?? assumeBlockMatch?.[1] ?? assumeBareMatch?.[1] ?? "")
          ).trim();

          if (synthAssumption) {
            const docTreeRoot = documentTrees.get(docUri)?.tree?.rootNode;
            const loc = findRequirementBlockInsertLocation(docText, docLines, document, diagnostic.range, docTreeRoot);
            if (loc) {
              actions.push({
                title: `Insert synthesized contract assumption '${synthAssumption}'`,
                kind: CodeActionKind.QuickFix,
                isPreferred: true,
                diagnostics: [diagnostic],
                edit: {
                  changes: {
                    [docUri]: [
                      {
                        range: { start: loc.insertPos, end: loc.insertPos },
                        newText: `${loc.indent}${synthAssumption}\n`,
                      },
                    ],
                  },
                },
              });
            }
          }
          continue;
        }

        // 2. S2010 (top-level-import-not-private): Make top-level import 'private'
        if (normSysmlCode === "S2010") {
          const lineIdx = diagnostic.range.start.line;
          const docTreeRoot = documentTrees.get(docUri)?.tree?.rootNode;
          const diagStartOffset = document.offsetAt(diagnostic.range.start);
          const diagEndOffset = document.offsetAt(diagnostic.range.end);
          const cstImportEdit = findImportVisibilityEditInCst(
            docTreeRoot,
            diagStartOffset,
            diagEndOffset,
            lineIdx,
            document,
          );
          let editRange: LspRange;
          let newText: string;

          if (cstImportEdit) {
            editRange = cstImportEdit.range;
            newText = cstImportEdit.newText;
          } else {
            const lineText = docLines[lineIdx] ?? "";
            const importLineMatch = /^(\s*)(?:(public|protected)\s+)?(import\b)/.exec(lineText);
            if (importLineMatch && importLineMatch[2]) {
              const visStart = importLineMatch[1]!.length;
              editRange = {
                start: { line: lineIdx, character: visStart },
                end: { line: lineIdx, character: visStart + importLineMatch[2].length },
              };
              newText = "private";
            } else if (importLineMatch) {
              const impCol = importLineMatch[1]!.length;
              editRange = {
                start: { line: lineIdx, character: impCol },
                end: { line: lineIdx, character: impCol },
              };
              newText = "private ";
            } else {
              editRange = {
                start: diagnostic.range.start,
                end: diagnostic.range.start,
              };
              newText = "private ";
            }
          }

          actions.push({
            title: "Make top-level import 'private'",
            kind: CodeActionKind.QuickFix,
            isPreferred: true,
            diagnostics: [diagnostic],
            edit: {
              changes: {
                [docUri]: [{ range: editRange, newText }],
              },
            },
          });
          continue;
        }

        // 3. S2011 (inherited-member-shadowing): Add ':>>' ('redefines') to shadowed member
        if (normSysmlCode === "S2011") {
          const shadowedName = /Member\s+'([^']+)'\s+shadows/i.exec(diagnostic.message)?.[1];
          const lineIdx = diagnostic.range.start.line;
          const diagStartOffset = document.offsetAt(diagnostic.range.start);
          const diagEndOffset = document.offsetAt(diagnostic.range.end);
          const rangeSlice = docText.slice(diagStartOffset, diagEndOffset);

          const docTreeRoot = documentTrees.get(docUri)?.tree?.rootNode;
          let insertChar = -1;
          if (shadowedName && rangeSlice === shadowedName) {
            insertChar = diagnostic.range.start.character;
          } else if (shadowedName && docTreeRoot) {
            const located = locateEnclosingCstNode(docTreeRoot, diagStartOffset, diagEndOffset, {
              row: lineIdx,
              column: diagnostic.range.start.character,
            });
            const enclosing = climbToEnclosingLineNode(located, lineIdx);
            const leaves = collectCstLeafNodes(enclosing, lineIdx);
            for (const leaf of leaves) {
              if (leaf.text === shadowedName && leaf.startPosition?.row === lineIdx) {
                insertChar = leaf.startPosition.column;
                break;
              }
            }
          }
          if (insertChar < 0 && rangeSlice && isIdentStartCode(rangeSlice.charCodeAt(0))) {
            insertChar = diagnostic.range.start.character;
          }

          if (insertChar >= 0) {
            const pos = { line: lineIdx, character: insertChar };
            actions.push({
              title: "Add ':>>' ('redefines') to shadowed member",
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              diagnostics: [diagnostic],
              edit: {
                changes: {
                  [docUri]: [{ range: { start: pos, end: pos }, newText: ":>> " }],
                },
              },
            });
          }
          continue;
        }

        // 4. S4021 (send-to-port-without-via): Replace 'to' keyword CST token with 'via' for port send
        if (normSysmlCode === "S4021") {
          const lineIdx = diagnostic.range.start.line;
          const docTreeRoot = documentTrees.get(docUri)?.tree?.rootNode;
          const diagStartOffset = document.offsetAt(diagnostic.range.start);
          const diagEndOffset = document.offsetAt(diagnostic.range.end);
          let sendEdit: QuickFixEdit | null = null;

          if (docTreeRoot) {
            const located = locateEnclosingCstNode(docTreeRoot, diagStartOffset, diagEndOffset, {
              row: lineIdx,
              column: diagnostic.range.start.character,
            });
            const enclosing = climbToEnclosingLineNode(located, lineIdx);
            const leaves = collectCstLeafNodes(enclosing, lineIdx);
            for (const leaf of leaves) {
              if ((leaf.text ?? "").trim() === "to") {
                sendEdit = patchCstNodeValue(leaf, "via", document);
                if (sendEdit) break;
              }
            }
          }

          if (!sendEdit) {
            const lineText = docLines[lineIdx] ?? "";
            const toMatch = /\bto\b(?=\s+[a-zA-Z_])/.exec(lineText);
            if (toMatch) {
              sendEdit = {
                range: {
                  start: { line: lineIdx, character: toMatch.index },
                  end: { line: lineIdx, character: toMatch.index + 2 },
                },
                newText: "via",
              };
            }
          }

          if (sendEdit) {
            actions.push({
              title: "Replace 'to' with 'via' for port send",
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              diagnostics: [diagnostic],
              edit: {
                changes: {
                  [docUri]: [sendEdit],
                },
              },
            });
          }
          continue;
        }
      }

      // ── Modelica SOTA Pedantic & Formal QuickFixes (M4160, M4163, M4167, M7826) ──
      const normModelicaCode =
        typeof rawDiagCode === "number"
          ? `M${rawDiagCode}`
          : typeof rawDiagCode === "string"
            ? /^\d{4}$/.test(rawDiagCode.trim())
              ? `M${rawDiagCode.trim()}`
              : rawDiagCode.trim().toUpperCase()
            : "";
      const isModelicaContext =
        !isSysmlDocOrDiag &&
        (/\.(?:mo|mos|msim)$/i.test(docUri) ||
          document.languageId === "modelica" ||
          document.languageId === "modelscript" ||
          /^M\d{4}$/i.test(normModelicaCode) ||
          Boolean(diagnostic.source?.toLowerCase().includes("modelica")) ||
          Boolean(diagnostic.source?.toLowerCase().includes("modelscript")));

      if (isModelicaContext) {
        if (normModelicaCode === "M4160") {
          const eachFix = buildM4160EachPrefixFix(document, diagnostic, docText, docLines);
          if (eachFix) {
            actions.push({
              title: eachFix.title,
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              diagnostics: [diagnostic],
              edit: { changes: { [docUri]: [eachFix.edit] } },
            });
          }
          continue;
        }

        if (normModelicaCode === "M4163") {
          const annFix = buildM4163DeprecatedAnnotationFix(document, diagnostic, docText, docLines);
          if (annFix) {
            actions.push({
              title: annFix.title,
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              diagnostics: [diagnostic],
              edit: { changes: { [docUri]: [annFix.edit] } },
            });
          }
          continue;
        }

        if (normModelicaCode === "M4167") {
          const homotopyFix = buildM4167MissingHomotopyFix(document, diagnostic, docText, docLines);
          if (homotopyFix) {
            actions.push({
              title: homotopyFix.title,
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              diagnostics: [diagnostic],
              edit: { changes: { [docUri]: [homotopyFix.edit] } },
            });
          }
          continue;
        }

        if (normModelicaCode === "M7826") {
          const repairFix = buildM7826InitInterpolantEdits(document, diagnostic, docText, docLines);
          if (repairFix) {
            actions.push({
              title: repairFix.title,
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              diagnostics: [diagnostic],
              edit: { changes: { [docUri]: repairFix.edits } },
            });
          }
          continue;
        }
      }

      if (diagnostic.source !== "modelscript" && diagnostic.source !== "modelica") continue;

      // Suggest adding import for unresolved references
      if (diagnostic.message.includes("not found") || diagnostic.message.includes("unresolved")) {
        // Extract the name from the diagnostic range
        const text = document.getText();
        const startOffset = document.offsetAt(diagnostic.range.start);
        const endOffset = document.offsetAt(diagnostic.range.end);
        const unresolvedName = text.substring(startOffset, endOffset);

        if (unresolvedName && isIdentStartCode(unresolvedName.charCodeAt(0))) {
          actions.push({
            title: `Import '${unresolvedName}'`,
            kind: CodeActionKind.QuickFix,
            diagnostics: [diagnostic],
            edit: {
              changes: {
                [params.textDocument.uri]: [
                  {
                    range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } },
                    newText: `import ${unresolvedName};\n`,
                  },
                ],
              },
            },
          });
        }
      }

      // Suggest homotopy operator wrapping for steep nonlinearities
      if (
        diagnostic.code === 5010 ||
        diagnostic.code === 5040 ||
        diagnostic.code === "homotopyRecommended" ||
        (diagnostic.message && diagnostic.message.includes("without homotopy"))
      ) {
        const text = document.getText();
        const startOffset = document.offsetAt(diagnostic.range.start);
        const endOffset = document.offsetAt(diagnostic.range.end);
        const termText = text.substring(startOffset, endOffset).trim();

        if (termText) {
          const deriveSimp = (kind: string, varName: string, options?: NonlinearSimpOptions) => {
            const startVal = options?.startVal ?? (varName.toLowerCase().startsWith("t") ? 300.0 : 1.0);
            switch (kind) {
              case "power": {
                const p = options?.power ?? 2;
                if (p === 2) {
                  const slope = 2 * startVal;
                  const intercept = startVal * startVal;
                  return `(${slope} * ${varName} - ${intercept})`;
                } else if (p === 4) {
                  const slope = 4 * Math.pow(startVal, 3);
                  const intercept = 3 * Math.pow(startVal, 4);
                  return `(${slope} * ${varName} - ${intercept})`;
                } else {
                  const slope = p * Math.pow(startVal, p - 1);
                  const intercept = (p - 1) * Math.pow(startVal, p);
                  return `(${slope.toFixed(4)} * ${varName} - ${intercept.toFixed(4)})`;
                }
              }
              case "quadratic_drag":
                return `(${varName} * ${startVal})`;
              case "exp": {
                const arg = options?.arg ?? varName;
                return `(1.0 + (${arg}))`;
              }
              case "sqrt": {
                const arg = options?.arg ?? varName;
                return `(1.0 + 0.5 * ((${arg}) - 1.0))`;
              }
              case "log": {
                const arg = options?.arg ?? varName;
                return `((${arg}) - 1.0)`;
              }
              default:
                return `/* linear proxy */ ${varName}`;
            }
          };

          const simplified = parseNonlinearSimplification(termText, deriveSimp);

          if (simplified) {
            actions.push({
              title: `Wrap '${termText}' with homotopy (Taylor linearization at start)`,
              kind: CodeActionKind.QuickFix,
              isPreferred: true,
              diagnostics: [diagnostic],
              edit: {
                changes: {
                  [params.textDocument.uri]: [
                    {
                      range: diagnostic.range,
                      newText: `homotopy(${termText}, ${simplified})`,
                    },
                  ],
                },
              },
            });
          }
        }
      }

      // Suggest QuickFix for unhandled scenario / missing guard in SysML v2 decision table
      if (
        diagnostic.code === "DECISION_TABLE_GAP" ||
        diagnostic.code === 4004 ||
        (diagnostic.message &&
          (diagnostic.message.includes("Unhandled input domain") ||
            diagnostic.message.includes("Missing guard scenario") ||
            diagnostic.message.includes("non-exhaustive")))
      ) {
        const fixSnippet = extractLineAfterLabel(diagnostic.message, "QuickFix:");
        const condText = extractLineAfterLabel(diagnostic.message, "condition:");
        const condition = condText || "/* unhandled condition */";
        const newSnippet =
          fixSnippet && fixSnippet.startsWith("else if")
            ? `\n  ${fixSnippet} {\n    // Auto-generated QuickFix\n  }`
            : `\n  else if (${condition}) {\n    // Auto-generated QuickFix for unhandled scenario\n  }`;

        actions.push({
          title: "Auto-repair: Insert missing guard scenario (QuickFix)",
          kind: CodeActionKind.QuickFix,
          isPreferred: true,
          diagnostics: [diagnostic],
          edit: {
            changes: {
              [params.textDocument.uri]: [
                {
                  range: {
                    start: diagnostic.range.end,
                    end: diagnostic.range.end,
                  },
                  newText: newSnippet,
                },
              ],
            },
          },
        });
      }
    }

    if (batchDriftEdits.length >= 2) {
      actions.push({
        title: `Synchronize all drifted parameters (${batchDriftEdits.length}) in this document`,
        kind: CodeActionKind.SourceFixAll,
        diagnostics: batchDriftDiags,
        edit: {
          changes: {
            [params.textDocument.uri]: batchDriftEdits,
          },
        },
      });
    }

    // ── Universal CompilerLint.fixes, dead/unused quick fixes, inline disable & SourceFixAll ──
    actions.push(
      ...collectUniversalDiagnosticCodeActions({
        document,
        diagnostics: params.context.diagnostics,
        plugin: actionPlugin,
        tree: documentTrees.get(docUri)?.tree as Parameters<typeof collectUniversalDiagnosticCodeActions>[0]["tree"],
        isKindAllowed,
      }),
    );

    return actions.filter((a) => isKindAllowed(a.kind));
  });

  connection.onWorkspaceSymbol((params) => {
    const query = params.query.toLowerCase();
    if (query.length < 2) return []; // Avoid returning too many results for short queries

    const symbols: {
      name: string;
      kind: SymbolKind;
      location: {
        uri: string;
        range: { start: { line: number; character: number }; end: { line: number; character: number } };
      };
    }[] = [];
    const MAX_RESULTS = 100;

    // Collect all registered workspace indices (deduplicated)
    const wsIndices = new Set<WorkspaceIndexSourceLike>();
    const addIndex = (idx: WorkspaceIndexSourceLike | WorkspaceIndexSourceLike[] | null | undefined) => {
      if (!idx) return;
      if (Array.isArray(idx)) {
        for (const item of idx) {
          if (item) wsIndices.add(item);
        }
      } else {
        wsIndices.add(idx);
      }
    };

    addIndex(getWorkspaceIndex?.());
    if (workspaceManager?.allWorkspaceIndices) {
      for (const idx of workspaceManager.allWorkspaceIndices.values()) {
        addIndex(idx);
      }
    }
    for (const plugin of globalLanguageRegistry.getAllPlugins()) {
      if (plugin.workspaceIndex) {
        addIndex(plugin.workspaceIndex as WorkspaceIndexSourceLike);
      }
    }

    const seenKeys = new Set<string>();
    for (const wsIdx of wsIndices) {
      if (symbols.length >= MAX_RESULTS) break;
      const unifiedIndex = typeof wsIdx.getIndex === "function" ? wsIdx.getIndex({ eager: true }) : wsIdx;
      if (!unifiedIndex?.symbols) continue;
      for (const entry of unifiedIndex.symbols.values()) {
        if (symbols.length >= MAX_RESULTS) break;
        if (!entry.name || entry.name.startsWith("<")) continue;

        let fqn = entry.name;
        let curr = entry.parentId;
        while (curr !== null && curr !== undefined) {
          const p = unifiedIndex.symbols.get(curr);
          if (p) {
            fqn = p.name + "." + fqn;
            curr = p.parentId;
          } else {
            break;
          }
        }

        if (fqn && fqn.toLowerCase().includes(query)) {
          const uri = entry.resourceId || "modelica:/lib";
          const dedupKey = `${uri}#${fqn}#${entry.startOffset ?? 0}`;
          if (seenKeys.has(dedupKey)) continue;
          seenKeys.add(dedupKey);
          // Fallback to startOffset/endOffset if line numbers aren't computed
          symbols.push({
            name: fqn,
            kind: SymbolKind.Class,
            location: {
              uri,
              range: {
                start: { line: 0, character: 0 },
                end: { line: 0, character: 0 },
              },
            },
          });
        }
      }
    }

    return symbols;
  });
}
