// SPDX-License-Identifier: AGPL-3.0-or-later

import type { SyntaxNode } from "../../../src-gen/bindings.js";
import { maskModelicaCommentsAndStrings } from "../scanner.js";
import type { ModelicaClassInstance } from "../types.js";
import { getAstNodeFromInstance, type ModelicaWasmParserLike } from "./cst-helpers.js";

function getRegisteredModelicaWasmParser(): ModelicaWasmParserLike | null {
  const g = globalThis as Record<string, unknown>;
  const map = g["__msWasmParsers"] as Map<string, unknown> | undefined;
  const candidate = (map instanceof Map ? (map.get("modelica") ?? map.get(".mo")) : undefined) ?? g["modelicaParser"];
  if (candidate && typeof (candidate as { parse?: unknown }).parse === "function") {
    return candidate as ModelicaWasmParserLike;
  }
  return null;
}

function unwrapParsedRoot(res: { rootNode?: SyntaxNode | null } | SyntaxNode | null | undefined): SyntaxNode | null {
  if (!res) return null;
  if ("rootNode" in res && res.rootNode) return res.rootNode;
  if ("type" in res && typeof res.startIndex === "number") return res;
  return null;
}

export function resolveModelicaCstRoot(
  docText: string,
  explicitRoot?: SyntaxNode | null,
  classInstance?: ModelicaClassInstance | null,
): SyntaxNode | null {
  if (explicitRoot && typeof explicitRoot.endIndex === "number" && explicitRoot.endIndex === docText.length) {
    return explicitRoot;
  }
  const instNode = getAstNodeFromInstance(classInstance);
  const treeAny = instNode?.tree as { sourceCode?: string; rootNode?: SyntaxNode } | undefined;
  if (treeAny?.sourceCode === docText && treeAny.rootNode) {
    return treeAny.rootNode;
  }
  const parser = getRegisteredModelicaWasmParser();
  if (parser) {
    try {
      return unwrapParsedRoot(parser.parse(docText));
    } catch {
      return null;
    }
  }
  return null;
}

export function hasCstNodeSyntaxError(node: SyntaxNode | null | undefined): boolean {
  if (!node) return false;
  const anyNode = node as unknown as {
    type?: string;
    typeId?: number;
    hasError?: boolean | (() => boolean);
    isError?: boolean | (() => boolean);
    isMissing?: boolean | (() => boolean);
  };
  if (anyNode.type === "ERROR" || anyNode.typeId === 65535) return true;
  if (typeof anyNode.isError === "function" ? anyNode.isError() : Boolean(anyNode.isError)) return true;
  if (typeof anyNode.isMissing === "function" ? anyNode.isMissing() : Boolean(anyNode.isMissing)) return true;
  if (typeof anyNode.hasError === "function" ? anyNode.hasError() : Boolean(anyNode.hasError)) return true;
  return false;
}

function countCstSyntaxErrorNodes(root: SyntaxNode | null | undefined, maxCap = 500): number {
  if (!root || !hasCstNodeSyntaxError(root)) return 0;
  let count = 0;
  const stack: SyntaxNode[] = [root];
  while (stack.length > 0 && count < maxCap) {
    const cur = stack.pop()!;
    const anyCur = cur as unknown as {
      type?: string;
      typeId?: number;
      isError?: boolean | (() => boolean);
      isMissing?: boolean | (() => boolean);
      children?: SyntaxNode[];
    };
    const isLeafErr =
      anyCur.type === "ERROR" ||
      anyCur.typeId === 65535 ||
      (typeof anyCur.isError === "function" ? anyCur.isError() : Boolean(anyCur.isError)) ||
      (typeof anyCur.isMissing === "function" ? anyCur.isMissing() : Boolean(anyCur.isMissing));
    if (isLeafErr) {
      count++;
      continue;
    }
    const children = anyCur.children;
    if (Array.isArray(children)) {
      for (let i = children.length - 1; i >= 0; i--) {
        const ch = children[i]!;
        if (hasCstNodeSyntaxError(ch)) stack.push(ch);
      }
    }
  }
  return count > 0 ? count : 1;
}

function computeDelimiterImbalance(masked: string): number {
  const stack: string[] = [];
  let unmatchedClosers = 0;
  const matchOpen: Record<string, string> = { ")": "(", "}": "{", "]": "[" };
  for (let i = 0; i < masked.length; i++) {
    const c = masked[i]!;
    if (c === "(" || c === "{" || c === "[") {
      stack.push(c);
    } else if (c === ")" || c === "}" || c === "]") {
      if (stack.length > 0 && stack[stack.length - 1] === matchOpen[c]) {
        stack.pop();
      } else {
        unmatchedClosers++;
      }
    }
  }
  return stack.length + unmatchedClosers;
}

/**
 * Post-edit syntax non-regression guard for Modelica diagram operations:
 * 1. Verifies comment/string/Q-IDENT-masked delimiter balance (`()`, `{}`, `[]`) never regresses.
 * 2. When the native WASM GLR Modelica parser is registered, enforces that a clean model (`0` CST errors)
 *    NEVER acquires any syntax error (`0` CST errors after edit), and a broken model never increases its CST error count.
 */
export function validatePostEditModelicaSyntax(
  beforeText: string,
  afterText: string,
  explicitParser?: ModelicaWasmParserLike | null,
): { ok: boolean; reason?: string } {
  if (beforeText === afterText) return { ok: true };

  const beforeImbalance = computeDelimiterImbalance(maskModelicaCommentsAndStrings(beforeText));
  const afterImbalance = computeDelimiterImbalance(maskModelicaCommentsAndStrings(afterText));
  if (beforeImbalance === 0 && afterImbalance > 0) {
    return { ok: false, reason: "Edit introduced unbalanced delimiters into balanced Modelica source." };
  }
  if (beforeImbalance > 0 && afterImbalance > beforeImbalance) {
    return { ok: false, reason: "Edit worsened delimiter imbalance in Modelica source." };
  }

  const parser = explicitParser ?? getRegisteredModelicaWasmParser();
  if (parser) {
    try {
      const beforeRoot = unwrapParsedRoot(parser.parse(beforeText));
      const afterRoot = unwrapParsedRoot(parser.parse(afterText));
      if (beforeRoot && afterRoot) {
        const beforeErrCount = countCstSyntaxErrorNodes(beforeRoot);
        const afterErrCount = countCstSyntaxErrorNodes(afterRoot);
        if (beforeErrCount === 0 && afterErrCount > 0) {
          return { ok: false, reason: `Edit introduced ${afterErrCount} Modelica CST syntax error(s).` };
        }
        if (beforeErrCount > 0 && afterErrCount > beforeErrCount) {
          return {
            ok: false,
            reason: `Edit increased Modelica CST syntax errors from ${beforeErrCount} to ${afterErrCount}.`,
          };
        }
      }
    } catch {
      // Fall back to delimiter check if parser throws synchronously
    }
  }

  return { ok: true };
}
