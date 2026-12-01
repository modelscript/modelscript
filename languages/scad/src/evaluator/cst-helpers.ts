// SPDX-License-Identifier: AGPL-3.0-or-later

import { invertAffineExpression } from "@modelscript/cad";
import type { ScadModifierChar } from "../feature-tree.js";
import type { ScadCstNode, ScadCstTree } from "../patcher.js";

export function isExpressionChild(c: ScadCstNode | null | undefined): c is ScadCstNode {
  if (!c) return false;
  const t = c.type;
  if (t === "[" || t === "]" || t === "(" || t === ")" || t === "," || t === ":" || t === "?" || t === ";") {
    return false;
  }
  const txt = c.text.trim();
  if (
    c.childCount === 0 &&
    (txt === "[" || txt === "]" || txt === "(" || txt === ")" || txt === "," || txt === ":" || txt === "?")
  ) {
    return false;
  }
  return true;
}

/**
 * Returns the OpenSCAD modifier character (`*`, `!`, `#`, `%`) if `node` is a modifier CST token
 * or parser-recovered `ERROR` node representing a single modifier prefix, otherwise `null`.
 */
export function extractModifierChar(node: ScadCstNode | null | undefined): ScadModifierChar | null {
  if (!node) return null;
  const txt = node.text.trim();
  if (txt === "*" || txt === "!" || txt === "#" || txt === "%") {
    if (node.type === "Modifier" || node.type === "ERROR" || node.type === txt) {
      return txt;
    }
  }
  return null;
}

/**
 * Checks whether `targetChild` is immediately preceded inside `parent` by an OpenSCAD modifier token.
 */
export function findPrecedingModifier(parent: ScadCstNode, targetChild: ScadCstNode): ScadModifierChar | null {
  const targetStart = targetChild.startIndex ?? targetChild.startOffset;
  let targetIdx = -1;
  for (let i = 0; i < parent.childCount; i++) {
    const ch = parent.child(i);
    if (!ch) continue;
    if (
      ch === targetChild ||
      (targetStart !== undefined && (ch.startIndex ?? ch.startOffset) === targetStart && ch.type === targetChild.type)
    ) {
      targetIdx = i;
      break;
    }
  }
  for (let i = targetIdx - 1; i >= 0; i--) {
    const prev = parent.child(i);
    if (!prev) continue;
    if (prev.type === "Comment" || prev.type === "LINE_COMMENT" || prev.type === "BLOCK_COMMENT") {
      continue;
    }
    return extractModifierChar(prev);
  }
  return null;
}

/**
 * Collects all `IDENTIFIER` token texts within a subtree, using fast zero-allocation
 * WASM linear-memory traversal when available.
 */
export function collectIdentifiers(node: ScadCstNode | null | undefined): string[] {
  const list: string[] = [];
  // Fast path: walk WASM linear-memory CST directly without allocating intermediate wrapper nodes
  if (node && typeof node.ptr === "number" && node.ptr > 0 && node.tree?.mem32 && node.tree?.facade?.syntaxNames) {
    const mem32: Uint32Array = node.tree.mem32;
    const maxBytePtr = mem32.length * 4;
    if (node.ptr + 12 > maxBytePtr) return list;
    const syntaxNames: string[] = node.tree.facade.syntaxNames;
    const enc = node.tree.facade.getInputEncoding ? node.tree.facade.getInputEncoding() : (node.tree._encoding ?? 1);
    const div = enc === 1 || enc === 2 ? 2 : enc === 3 || enc === 4 ? 4 : 1;

    const ptrStack: number[] = [];
    const offsetStack: number[] = [];
    const visited = new Set<number>([node.ptr]);
    const rootIsLeaf = ((mem32[node.ptr >>> 2]! >>> 16) & 8192) !== 0;
    let curPtr = rootIsLeaf ? 0 : mem32[(node.ptr + 12) >>> 2]!;
    let curOff = (node._startOffset ?? 0) + (node._cachedPad ?? 0);

    while (true) {
      if (curPtr !== 0 && curPtr + 12 <= maxBytePtr && !visited.has(curPtr)) {
        visited.add(curPtr);
        const tf = mem32[curPtr >>> 2]!;
        const tid = tf & 0xffff;
        const tName = syntaxNames[tid] || "";
        const flags = tf >>> 16;
        const isLeaf = (flags & 8192) !== 0;
        const w1 = mem32[(curPtr + 4) >>> 2]!;
        const len = isLeaf ? w1 & 0xfff : w1;
        const pad = isLeaf ? (w1 >>> 12) & 0xfff : mem32[(curPtr + 8) >>> 2]!;
        const isInv = (flags & 4) !== 0;

        if (!isInv && tName === "IDENTIFIER" && node.tree.sourceCode) {
          const s = Math.floor((curOff + pad) / div);
          const e = Math.floor((curOff + pad + len) / div);
          list.push(node.tree.sourceCode.substring(s, e).trim());
        }

        const nextPtr = isLeaf ? mem32[(curPtr + 8) >>> 2]! : mem32[(curPtr + 16) >>> 2]!;
        const nextOff = curOff + pad + len;
        const grandChildPtr = isLeaf ? 0 : mem32[(curPtr + 12) >>> 2]!;

        if (grandChildPtr !== 0 && grandChildPtr + 12 <= maxBytePtr && !visited.has(grandChildPtr)) {
          if (nextPtr !== 0 && nextPtr + 12 <= maxBytePtr && !visited.has(nextPtr)) {
            ptrStack.push(nextPtr);
            offsetStack.push(nextOff);
          }
          curPtr = grandChildPtr;
          curOff = curOff + pad;
        } else {
          curPtr = nextPtr;
          curOff = nextOff;
        }
      } else {
        if (ptrStack.length === 0) break;
        curPtr = ptrStack.pop()!;
        curOff = offsetStack.pop()!;
      }
    }
    return list;
  }

  const visit = (n: ScadCstNode | null | undefined) => {
    if (!n) return;
    if (n.type === "IDENTIFIER") {
      list.push(n.text.trim());
    }
    for (let i = 0; i < n.childCount; i++) {
      visit(n.child(i));
    }
  };
  visit(node);
  return list;
}

/**
 * Resolves the single free driving variable name for an individual primitive slot expression.
 * Returns `undefined` for numeric literals, multi-variable formulas (`w1 + w2`), or non-affine
 * formulas (`r * r`, `sin(x)`) so unrelated slots are never mis-attributed.
 */
export function extractSlotVariable(exprNode: ScadCstNode | null | undefined): string | undefined {
  if (!exprNode) return undefined;
  const unique = Array.from(new Set(collectIdentifiers(exprNode)));
  if (unique.length !== 1) return undefined;
  const exprText = exprNode.text.trim();
  const inv = invertAffineExpression(exprText, 0);
  if (inv.locked || inv.kind !== "single_var_affine") return undefined;
  return inv.variableName ?? unique[0];
}

/**
 * Finds the first direct child node matching `targetType`, utilizing WASM linear-memory
 * pointer traversal when uncached to avoid allocating sibling CST node wrappers.
 */
export function findChildByType(node: ScadCstNode | null | undefined, targetType: string): ScadCstNode | null {
  if (!node) return null;
  if (
    typeof node.ptr === "number" &&
    node.ptr > 0 &&
    node.tree?.mem32 &&
    node.tree?.facade?.syntaxNames &&
    !(node as unknown as { _cachedChildren?: unknown })._cachedChildren
  ) {
    const mem32: Uint32Array = node.tree.mem32;
    const maxBytePtr = mem32.length * 4;
    if (node.ptr + 12 > maxBytePtr) return null;
    const syntaxNames: string[] = node.tree.facade.syntaxNames;
    type ScadCstNodeConstructor = new (
      tree: ScadCstTree,
      ptr: number,
      startOffset: number,
      parent: ScadCstNode | null,
      pad: number,
      len: number,
      typeId: number,
      fieldId: number,
    ) => ScadCstNode;
    const NodeCtor = node.constructor as unknown as ScadCstNodeConstructor;

    const ptrStack: number[] = [];
    const offsetStack: number[] = [];
    const visited = new Set<number>([node.ptr]);
    const rootIsLeaf = ((mem32[node.ptr >>> 2]! >>> 16) & 8192) !== 0;
    let curPtr = rootIsLeaf ? 0 : mem32[(node.ptr + 12) >>> 2]!;
    let curOff = (node._startOffset ?? 0) + (node._cachedPad ?? 0);

    while (true) {
      if (curPtr !== 0 && curPtr + 12 <= maxBytePtr && !visited.has(curPtr)) {
        visited.add(curPtr);
        const tf = mem32[curPtr >>> 2]!;
        const tid = tf & 0xffff;
        const tName = syntaxNames[tid] || "";
        const flags = tf >>> 16;
        const isLeaf = (flags & 8192) !== 0;
        const w1 = mem32[(curPtr + 4) >>> 2]!;
        const len = isLeaf ? w1 & 0xfff : w1;
        const pad = isLeaf ? (w1 >>> 12) & 0xfff : mem32[(curPtr + 8) >>> 2]!;
        const isInv = (flags & 4) !== 0;

        const nextPtr = isLeaf ? mem32[(curPtr + 8) >>> 2]! : mem32[(curPtr + 16) >>> 2]!;
        const nextOff = curOff + pad + len;

        if (tName.startsWith("_") || isInv) {
          if (nextPtr !== 0 && nextPtr + 12 <= maxBytePtr && !visited.has(nextPtr)) {
            ptrStack.push(nextPtr);
            offsetStack.push(nextOff);
          }
          curPtr = isLeaf ? 0 : mem32[(curPtr + 12) >>> 2]!;
          curOff = curOff + pad;
          continue;
        } else if (tName === targetType) {
          return new NodeCtor(node.tree, curPtr, curOff, node, pad, len, tid, -1);
        }

        curOff = nextOff;
        curPtr = nextPtr;
      } else {
        if (ptrStack.length === 0) break;
        curPtr = ptrStack.pop()!;
        curOff = offsetStack.pop()!;
      }
    }
    return null;
  }

  for (let i = 0; i < node.childCount; i++) {
    const c = node.child(i);
    if (c && c.type === targetType) return c;
  }
  return null;
}
