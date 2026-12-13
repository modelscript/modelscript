// SPDX-License-Identifier: AGPL-3.0-or-later

import { type CSTTree, type SymbolEntry, type SymbolId, type SymbolIndex } from "../../runtime.js";
import type { CstSyntaxNodeLike, CstTreeLike, SymbolIndexWithWorkspace } from "./types.js";

/**
 * Extracts raw source text for the character span `[startOffset, endOffset]` from the backing CST or document store.
 */
export function getCstTextFromEngine(
  tree: CSTTree | null,
  index: SymbolIndex,
  startOffset: number,
  endOffset: number,
  entry?: SymbolEntry,
): string | null {
  const start = startOffset !== undefined ? startOffset : entry ? entry.startOffset : 0;
  const end = endOffset !== undefined ? endOffset : entry ? entry.endOffset : 0;
  const treeLike = tree as CstTreeLike | null | undefined;
  if (treeLike && typeof treeLike.getText === "function") {
    const text = treeLike.getText(start, end, entry);
    if (text !== null && text !== undefined) return text;
  }
  const idxWithWs = index as SymbolIndexWithWorkspace;
  const docs = idxWithWs.documents || idxWithWs.workspace?.documents || idxWithWs.workspaceIndex?.documents;
  if (entry?.resourceId && docs) {
    const doc = docs.get(entry.resourceId);
    if (doc && typeof doc.getText === "function") {
      return doc.getText().substring(start, end);
    }
  }
  if (treeLike && typeof treeLike.sourceCode === "string") {
    const src = treeLike.sourceCode;
    if (start >= 0 && start <= src.length) {
      return src.substring(start, Math.min(end, src.length));
    }
  }
  if (treeLike && treeLike.rootNode) {
    const root = treeLike.rootNode;
    const src = root.tree?.sourceCode ?? root.tree?.text;
    if (typeof src === "string" && start >= 0 && start <= src.length) {
      return src.substring(start, Math.min(end, src.length));
    }
    const text = root.text;
    const offset = root.startOffset ?? root.startIndex ?? 0;
    if (typeof text === "string" && start >= offset && start - offset <= text.length) {
      return text.substring(start - offset, Math.min(end - offset, text.length));
    }
  }
  return null;
}

/**
 * Recovers the smallest CST node enclosing `[startOffset, endOffset]` from the backing syntax tree.
 */
export function getCstNodeRangeFromEngine(
  tree: CSTTree | null,
  index: SymbolIndex,
  startOffset: number,
  endOffset: number,
  entry?: SymbolEntry,
): unknown | null {
  const start = startOffset !== undefined ? startOffset : entry ? entry.startOffset : 0;
  const end = endOffset !== undefined ? endOffset : entry ? entry.endOffset : 0;
  let treeToUse: CstTreeLike | null | undefined = tree as CstTreeLike | null | undefined;
  const idxWithWs = index as SymbolIndexWithWorkspace;
  const docs = idxWithWs.documents || idxWithWs.workspace?.documents || idxWithWs.workspaceIndex?.documents;
  if (entry?.resourceId && docs) {
    const doc = docs.get(entry.resourceId);
    if (doc && doc.tree) {
      treeToUse = doc.tree;
    }
  }
  if (treeToUse && typeof treeToUse.getNode === "function") {
    const node = treeToUse.getNode(start, end, entry);
    if (node) return node;
  }
  if (treeToUse && treeToUse.rootNode) {
    const root = treeToUse.rootNode;
    if (typeof root.descendantForIndex === "function") {
      return root.descendantForIndex(start, end);
    }
    if (typeof root.descendantForByteRange === "function") {
      return root.descendantForByteRange(start, end);
    }
    const findNode = (n: CstSyntaxNodeLike): CstSyntaxNodeLike | null => {
      const s = n.startOffset ?? n.startIndex ?? -1;
      const e = n.endOffset ?? n.endIndex ?? -1;
      if (s === start && e === end) return n;
      for (const c of n.children || []) {
        const cs = c.startOffset ?? c.startIndex ?? -1;
        const ce = c.endOffset ?? c.endIndex ?? -1;
        if (cs <= start && ce >= end) {
          const found = findNode(c);
          if (found) return found;
        }
      }
      return s <= start && e >= end ? n : null;
    };
    return findNode(root);
  }
  return null;
}

/**
 * Ensures lazy-loaded workspace files along the package hierarchy of `fqn` are parsed and merged into `index`.
 */
export function ensureFQNIndexedOnEngine(
  index: SymbolIndex,
  fqn: string,
  invalidateFn: (changedIds: Set<SymbolId>, structuralChangedIds?: Set<SymbolId>) => void,
): void {
  const idxWithWs = index as SymbolIndexWithWorkspace | undefined;
  const ws = idxWithWs?.workspace ?? idxWithWs?.workspaceIndex ?? idxWithWs?.globalWorkspaceIndex;
  if (ws && typeof ws.ensureFQNIndexed === "function") {
    ws.ensureFQNIndexed(fqn);
    const lazyChanges = typeof ws.takeLazyChangedIds === "function" ? ws.takeLazyChangedIds() : null;
    const hadChanges = lazyChanges ? lazyChanges.changedIds.size > 0 : true;
    if (hadChanges && typeof ws.getIndex === "function" && index) {
      const newIdx = ws.getIndex();
      if (newIdx && newIdx !== index) {
        if (lazyChanges && lazyChanges.changedIds.size > 0) {
          for (const id of lazyChanges.changedIds) {
            const entry = newIdx.symbols?.get(id);
            if (!entry) continue;
            index.symbols?.set(id, entry);
            if (index.byName && entry.name) {
              const arr = index.byName.get(entry.name);
              if (arr) {
                if (!arr.includes(id)) arr.push(id);
              } else {
                index.byName.set(entry.name, [id]);
              }
            }
            if (index.childrenOf) {
              const pArr = index.childrenOf.get(entry.parentId ?? null);
              if (pArr) {
                if (!pArr.includes(id)) pArr.push(id);
              } else {
                index.childrenOf.set(entry.parentId ?? null, [id]);
              }
            }
            if (index.symbolsByResource && entry.resourceId) {
              const rArr = index.symbolsByResource.get(entry.resourceId);
              if (rArr) {
                if (!rArr.includes(id)) rArr.push(id);
              } else {
                index.symbolsByResource.set(entry.resourceId, [id]);
              }
            }
          }
        } else {
          if (newIdx.symbols && index.symbols) {
            for (const [id, entry] of newIdx.symbols.entries()) {
              index.symbols.set(id, entry);
            }
          }
          if (newIdx.byName && index.byName) {
            for (const [name, ids] of newIdx.byName.entries()) {
              const existing = index.byName.get(name);
              if (existing) {
                const merged = Array.from(new Set([...existing, ...ids]));
                index.byName.set(name, merged);
              } else {
                index.byName.set(name, ids);
              }
            }
          }
          if (newIdx.childrenOf && index.childrenOf) {
            for (const [parentId, childIds] of newIdx.childrenOf.entries()) {
              const existing = index.childrenOf.get(parentId);
              if (existing) {
                const merged = Array.from(new Set([...existing, ...childIds]));
                index.childrenOf.set(parentId, merged);
              } else {
                index.childrenOf.set(parentId, childIds);
              }
            }
          }
        }
      }
    }
    if (lazyChanges && lazyChanges.changedIds.size > 0) {
      invalidateFn(lazyChanges.changedIds, lazyChanges.structuralChangedIds);
    }
  }
}
