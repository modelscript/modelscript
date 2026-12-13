// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  Durability,
  getSymbolDomain,
  LanguageDomainId,
  makePolyglotSymbolId,
  type Memo,
  type SymbolEntry,
  type SymbolId,
  type SymbolIndex,
} from "../../runtime.js";
import { computeSymbolFingerprint, isStdlibResourceId, type QueryEngineInternalState, shallowEqual } from "./types.js";

/** Registers reverse-dependency edges for a newly stored or hydrated memo. */
export function linkMemoReverseDeps(state: QueryEngineInternalState, key: number, memo: Memo): void {
  if (memo.inputs) {
    const len = memo.inputs.length;
    for (let i = 0; i < len; i++) {
      const symId = memo.inputs[i]!;
      let set = state.inputReverseDependencies.get(symId);
      if (!set) {
        set = new Set();
        state.inputReverseDependencies.set(symId, set);
      }
      set.add(key);
    }
  }
  if (memo.byNames) {
    for (const name of memo.byNames) {
      let set = state.byNameReverseDependencies.get(name);
      if (!set) {
        set = new Set();
        state.byNameReverseDependencies.set(name, set);
      }
      set.add(key);
    }
  }
  if (memo.domains) {
    for (const dom of memo.domains) {
      let set = state.domainReverseDependencies.get(dom);
      if (!set) {
        set = new Set();
        state.domainReverseDependencies.set(dom, set);
      }
      set.add(key);
    }
  }
  if (memo.queries) {
    for (const q of memo.queries) {
      const depKey = q.key ?? state.memoKey(q.queryName, q.symbolId, q.argsHash);
      let set = state.queryReverseDependencies.get(depKey);
      if (!set) {
        set = new Set();
        state.queryReverseDependencies.set(depKey, set);
      }
      set.add(key);
    }
  }
}

/** Unlinks all reverse-dependency edges associated with `memo`. */
export function unlinkMemoReverseDeps(state: QueryEngineInternalState, key: number, memo: Memo): void {
  if (memo.inputs) {
    for (let i = 0; i < memo.inputs.length; i++) {
      const symId = memo.inputs[i]!;
      const set = state.inputReverseDependencies.get(symId);
      if (set) {
        set.delete(key);
        if (set.size === 0) state.inputReverseDependencies.delete(symId);
      }
    }
  }
  if (memo.byNames) {
    for (const name of memo.byNames) {
      const set = state.byNameReverseDependencies.get(name);
      if (set) {
        set.delete(key);
        if (set.size === 0) state.byNameReverseDependencies.delete(name);
      }
    }
  }
  if (memo.domains) {
    for (const dom of memo.domains) {
      const set = state.domainReverseDependencies.get(dom);
      if (set) {
        set.delete(key);
        if (set.size === 0) state.domainReverseDependencies.delete(dom);
      }
    }
  }
  if (memo.queries) {
    for (const q of memo.queries) {
      const depKey = q.key ?? state.memoKey(q.queryName, q.symbolId, q.argsHash);
      const set = state.queryReverseDependencies.get(depKey);
      if (set) {
        set.delete(key);
        if (set.size === 0) state.queryReverseDependencies.delete(depKey);
      }
    }
  }
}

/** Deletes a memo entry and unlinks all of its reverse-dependency references. */
export function deleteMemoFromState(state: QueryEngineInternalState, key: number): void {
  const memo = state.memos.get(key);
  if (!memo) return;
  state.memos.delete(key);
  unlinkMemoReverseDeps(state, key, memo);
}

/**
 * Marks the owning symbols of `seedKeys` and of every memo that transitively depends on them
 * dirty in all incremental lint caches.
 */
export function markLintDirtyTransitive(state: QueryEngineInternalState, seedKeys: Iterable<number>): void {
  if (state.dirtyLintSymbols.size === 0) return;
  const visited = new Set<number>();
  const stack: number[] = [];
  for (const k of seedKeys) {
    if (!visited.has(k)) {
      visited.add(k);
      stack.push(k);
    }
  }
  while (stack.length > 0) {
    const key = stack.pop()!;
    const depSymId = state.symbolIdFromKey(key);
    for (const cacheDirtySet of state.dirtyLintSymbols.values()) {
      cacheDirtySet.add(depSymId);
    }
    const dependents = state.queryReverseDependencies.get(key);
    if (!dependents) continue;
    for (const d of dependents) {
      if (!visited.has(d)) {
        visited.add(d);
        stack.push(d);
      }
    }
  }
}

/**
 * Diffs `newIndex` against `state.index` when explicit changed IDs are omitted, swaps `state.index`,
 * and triggers incremental invalidation.
 */
export function updateEngineIndex(
  state: QueryEngineInternalState,
  newIndex: SymbolIndex,
  explicitChangedIds?: Set<SymbolId>,
  structuralChangedIds?: Set<SymbolId>,
  explicitChangedNames?: Set<string>,
): void {
  const changedIds = explicitChangedIds ? new Set<SymbolId>(explicitChangedIds) : new Set<SymbolId>();
  const changedNames = explicitChangedNames ? new Set<string>(explicitChangedNames) : new Set<string>();

  if (explicitChangedIds && explicitChangedIds.size > 0) {
    for (const id of explicitChangedIds) {
      const oldName = state.index.symbols.get(id)?.name ?? state.symbolNames.get(id);
      const newName = newIndex.symbols.get(id)?.name;
      if (oldName) changedNames.add(oldName);
      if (newName) changedNames.add(newName);
    }
  }

  if (!explicitChangedIds || explicitChangedIds.size === 0) {
    if (state.index !== newIndex) {
      for (const [id, oldEntry] of state.index.symbols) {
        if (!newIndex.symbols.has(id)) {
          changedIds.add(id);
          if (oldEntry.name) changedNames.add(oldEntry.name);
        }
      }
    }
    for (const [id, prevName] of state.symbolNames) {
      if (!newIndex.symbols.has(id)) {
        changedIds.add(id);
        if (prevName) changedNames.add(prevName);
      }
    }
    const sameIndex = state.index === newIndex;
    for (const [id, entry] of newIndex.symbols) {
      const old = sameIndex ? undefined : state.index.symbols.get(id);
      const prevName = old?.name ?? state.symbolNames.get(id);
      if (!old && prevName === undefined) {
        changedIds.add(id);
        if (entry.name) changedNames.add(entry.name);
      } else if (
        (old &&
          (old.startOffset !== entry.startOffset ||
            old.endOffset !== entry.endOffset ||
            old.name !== entry.name ||
            old.kind !== entry.kind ||
            old.parentId !== entry.parentId ||
            old.ruleName !== entry.ruleName ||
            old.fieldName !== entry.fieldName ||
            old.resourceId !== entry.resourceId ||
            !shallowEqual(old.metadata, entry.metadata) ||
            !shallowEqual(old.exports, entry.exports) ||
            !shallowEqual(old.inherits, entry.inherits))) ||
        (prevName !== undefined && prevName !== entry.name) ||
        (sameIndex &&
          (!entry.resourceId || !isStdlibResourceId(entry.resourceId)) &&
          state.symbolFingerprints.get(id) !== computeSymbolFingerprint(entry))
      ) {
        changedIds.add(id);
        if (entry.name) changedNames.add(entry.name);
        if (prevName) changedNames.add(prevName);
      }
    }
  }

  state.index = newIndex;
  invalidateEngine(state, changedIds, structuralChangedIds, changedNames);
}

/**
 * Advances `currentRevision` and propagates invalidations through reverse dependency graphs,
 * lint caches, and polyglot correspondence links.
 */
export function invalidateEngine(
  state: QueryEngineInternalState,
  changedSymbolIds: Set<SymbolId> | SymbolId[],
  structuralChangedIds?: Set<SymbolId>,
  changedNames?: Set<string>,
): void {
  state.currentRevision++;
  const rawIds = changedSymbolIds instanceof Set ? changedSymbolIds : new Set(changedSymbolIds);
  const ids = new Set<SymbolId>(rawIds);
  const structIds = structuralChangedIds ? new Set<SymbolId>(structuralChangedIds) : undefined;

  if (state.activeDomains.size > 0) {
    for (const id of rawIds) {
      if (id > 0 && getSymbolDomain(id) === 0) {
        for (const d of state.activeDomains) {
          const polyId = makePolyglotSymbolId(d, id);
          if (
            state.index.symbols.has(polyId) ||
            state.symbolNames.has(polyId) ||
            state.hasSymbolRevision(polyId) ||
            state.inputReverseDependencies.has(polyId)
          ) {
            ids.add(polyId);
          }
        }
      }
    }
    if (structuralChangedIds && structIds) {
      for (const id of structuralChangedIds) {
        if (id > 0 && getSymbolDomain(id) === 0) {
          for (const d of state.activeDomains) {
            const polyId = makePolyglotSymbolId(d, id);
            if (
              state.index.symbols.has(polyId) ||
              state.symbolNames.has(polyId) ||
              state.hasSymbolRevision(polyId) ||
              state.inputReverseDependencies.has(polyId)
            ) {
              structIds.add(polyId);
            }
          }
        }
      }
    }
  }

  if (state.virtualsByBase.size > 0) {
    for (const baseId of Array.from(ids)) {
      const virtualIds = state.virtualsByBase.get(baseId);
      if (!virtualIds) continue;
      const updatedBase = state.index.symbols.get(baseId);
      for (const vid of virtualIds) {
        ids.add(vid);
        if (structIds?.has(baseId)) structIds.add(vid);
        if (updatedBase) {
          state.virtualEntries.set(vid, {
            ...updatedBase,
            id: vid,
            startOffset: updatedBase.startOffset,
            endOffset: updatedBase.endOffset,
            metadata: { ...updatedBase.metadata },
          });
        }
      }
    }
  }

  let maxChangedDurability: Durability = Durability.Low;
  let structureChanged = false;
  for (const id of ids) {
    state.registerSymbolDomain(id);
    state.setSymbolRevision(id, state.currentRevision);
    const idDur = state.getInputDurability(id);
    if (idDur > maxChangedDurability) maxChangedDurability = idDur;
    const domain = getSymbolDomain(id);
    if (domain !== LanguageDomainId.Default) {
      state.incrementDomainRevision(domain);
    }
    const entry = state.index.symbols.get(id);
    const prevName = state.symbolNames.get(id);
    if (entry) {
      if (prevName === undefined) {
        structureChanged = true;
        if (entry.name) state.invalidateByName(entry.name);
      } else if (prevName !== entry.name) {
        if (entry.name) state.invalidateByName(entry.name);
        if (prevName) state.invalidateByName(prevName);
      }
      state.symbolNames.set(id, entry.name);
      if (!entry.resourceId || !isStdlibResourceId(entry.resourceId)) {
        state.symbolFingerprints.set(id, computeSymbolFingerprint(entry));
      }
    } else if (prevName) {
      structureChanged = true;
      state.invalidateByName(prevName);
      state.symbolNames.delete(id);
      state.symbolFingerprints.delete(id);
    }
  }

  if (ids.size > 0 || (changedNames && changedNames.size > 0)) {
    state.bumpDurabilityRevision(maxChangedDurability);
  }
  if (structureChanged) {
    state.globalStructureRevision = state.currentRevision;
  }

  if (changedNames) {
    for (const name of changedNames) {
      state.invalidateByName(name);
    }
  }

  if (structIds) {
    for (const id of structIds) {
      const dependentKeys = state.inputReverseDependencies.get(id);
      if (dependentKeys) {
        const keysCopy = Array.from(dependentKeys);
        markLintDirtyTransitive(state, keysCopy);
        for (const key of keysCopy) {
          deleteMemoFromState(state, key);
        }
      }
      const entry = state.index.symbols.get(id);
      if (entry?.name) {
        state.invalidateByName(entry.name);
      }
    }
  }

  for (const id of ids) {
    for (const cacheDirtySet of state.dirtyLintSymbols.values()) {
      cacheDirtySet.add(id);
    }
    const dependentKeys = state.inputReverseDependencies.get(id);
    if (dependentKeys) {
      markLintDirtyTransitive(state, dependentKeys);
    }
  }

  if (state.correspondenceIndex) {
    const markStaleCascading =
      typeof state.correspondenceIndex.markStaleCascading === "function"
        ? state.correspondenceIndex.markStaleCascading.bind(state.correspondenceIndex)
        : null;
    const markStale =
      typeof state.correspondenceIndex.markStale === "function"
        ? state.correspondenceIndex.markStale.bind(state.correspondenceIndex)
        : null;
    for (const id of ids) {
      if (markStaleCascading) {
        if (markStale) {
          markStale(id);
        }
        const slots = state.correspondenceSlotsBySymbol?.get(id);
        if (slots && slots.size > 0) {
          for (const slot of slots) {
            markStaleCascading(slot);
          }
        } else {
          const parentSlot = state.correspondenceSlotMap?.get(id);
          if (parentSlot !== undefined) {
            markStaleCascading(parentSlot);
          }
        }
      } else if (markStale) {
        const slots = state.correspondenceSlotsBySymbol?.get(id);
        if (slots && slots.size > 0) {
          for (const slot of slots) {
            markStale(slot);
          }
        } else {
          const slot = state.correspondenceSlotMap?.get(id);
          if (slot !== undefined) {
            markStale(slot);
          }
        }
      }
    }
  }
}

/**
 * Purges cached diagnostics, reverse dependencies, and symbol snapshots for a disposed document.
 */
export function disposeDocumentOnEngine(state: QueryEngineInternalState, resourceId: string): void {
  state.lintCache.delete(resourceId);
  state.dirtyLintSymbols.delete(resourceId);
  state.lintCacheRevision.delete(resourceId);
  const norm = (u: string) => u.replace(/^([a-z0-9+-]+):\/{0,3}/i, "$1:///");
  const targetNorm = norm(resourceId);
  state.lintCache.delete(targetNorm);
  state.dirtyLintSymbols.delete(targetNorm);
  state.lintCacheRevision.delete(targetNorm);

  const disposedEntries: [SymbolId, SymbolEntry][] = [];
  const byRes = state.index.symbolsByResource?.get(resourceId) ?? state.index.symbolsByResource?.get(targetNorm);
  if (byRes) {
    for (const id of byRes) {
      const entry = state.index.symbols.get(id);
      if (entry) disposedEntries.push([id, entry]);
    }
  } else {
    for (const [id, entry] of state.index.symbols) {
      if (entry.resourceId && norm(entry.resourceId) === targetNorm) {
        disposedEntries.push([id, entry]);
      }
    }
  }

  if (disposedEntries.length === 0) return;

  const rev = ++state.currentRevision;
  state.globalStructureRevision = rev;
  let maxDur: Durability = Durability.Low;
  for (const [id, entry] of disposedEntries) {
    state.setSymbolRevision(id, rev);
    const idDur = state.getInputDurability(id);
    if (idDur > maxDur) maxDur = idDur;
    const dependentKeys = state.inputReverseDependencies.get(id);
    if (dependentKeys) {
      const keysCopy = Array.from(dependentKeys);
      markLintDirtyTransitive(state, keysCopy);
      for (const key of keysCopy) {
        deleteMemoFromState(state, key);
      }
    }
    if (entry.name) {
      state.invalidateByName(entry.name);
    }
    state.symbolNames.delete(id);
    state.symbolFingerprints.delete(id);
    for (const cacheDirtySet of state.dirtyLintSymbols.values()) {
      cacheDirtySet.add(id);
    }
  }
  state.bumpDurabilityRevision(maxDur);
}
