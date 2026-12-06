// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  getLanguageDomainId,
  getSymbolDomain,
  LanguageDomainId,
  type SymbolEntry,
  type SymbolId,
  type SymbolIndex,
} from "../../runtime.js";
import type { CorrespondenceIndexLike } from "./types.js";

export interface PolyglotResolutionHost {
  index: SymbolIndex;
  correspondenceIndex?: CorrespondenceIndexLike | undefined;
  correspondenceSlotMap?: Map<SymbolId, number> | undefined;
  correspondenceSlotToSymbols?: Map<number, Set<SymbolId>> | undefined;
  resolveEntry(id: SymbolId): SymbolEntry | undefined;
  allEntries(): IterableIterator<SymbolEntry>;
}

/**
 * Resolves a cross-language symbol reference to its `SymbolId`.
 */
export function resolvePolyglotSymbolOnEngine(
  host: PolyglotResolutionHost,
  fqn: string,
  targetDomain?: LanguageDomainId,
): SymbolId | null {
  if (!fqn || typeof fqn !== "string") return null;
  const trimmed = fqn.trim();
  if (!trimmed) return null;

  let searchDomain = targetDomain;
  let pathStr = trimmed;

  const prefixMatch = pathStr.match(/^([-a-zA-Z0-9_]+)(?:::|\/\/)(.*)$/);
  if (prefixMatch && prefixMatch[1] && prefixMatch[2]) {
    const detectedDomain = getLanguageDomainId(prefixMatch[1]);
    if (detectedDomain !== LanguageDomainId.Default) {
      searchDomain = detectedDomain;
      pathStr = prefixMatch[2];
    }
  }

  const entryMatchesDomain = (entry: SymbolEntry, expected: LanguageDomainId | undefined): boolean => {
    if (expected === undefined) return true;
    const bitDomain = getSymbolDomain(entry.id);
    if (bitDomain !== 0) return bitDomain === expected;
    if (entry.language) return getLanguageDomainId(entry.language) === expected;
    return false;
  };

  const exactCandidates = host.index.byName.get(pathStr);
  if (exactCandidates) {
    for (const cid of exactCandidates) {
      const entry = host.resolveEntry(cid);
      if (entry && entryMatchesDomain(entry, searchDomain)) {
        return entry.id;
      }
    }
  }

  const segments = pathStr.split(/::|\./).filter((s) => s.length > 0);
  if (segments.length === 0) return null;

  const rootCandidates = host.index.byName.get(segments[0]!) || [];
  for (const candId of rootCandidates) {
    const cand = host.resolveEntry(candId);
    if (!cand) continue;
    if (!entryMatchesDomain(cand, searchDomain)) {
      continue;
    }

    if (segments.length === 1) {
      return cand.id;
    }

    let currentId: SymbolId | null = cand.id;
    for (let i = 1; i < segments.length; i++) {
      const seg = segments[i]!;
      const childIds = host.index.childrenOf.get(currentId) || [];
      let nextChild: SymbolEntry | null = null;
      for (const cid of childIds) {
        const centry = host.resolveEntry(cid);
        if (centry && centry.name === seg) {
          nextChild = centry;
          break;
        }
      }
      if (!nextChild) {
        currentId = null;
        break;
      }
      currentId = nextChild.id;
    }

    if (currentId !== null) {
      return currentId;
    }
  }

  const leafName = segments[segments.length - 1]!;
  const leafCandidates = host.index.byName.get(leafName) || [];
  for (const lid of leafCandidates) {
    const entry = host.resolveEntry(lid);
    if (!entry || !entryMatchesDomain(entry, searchDomain)) continue;
    if (entry.metadata?.["qualifiedName"] === pathStr || entry.metadata?.["fqn"] === pathStr) {
      return entry.id;
    }
  }

  for (const entry of host.allEntries()) {
    if (!entryMatchesDomain(entry, searchDomain)) {
      continue;
    }
    if (
      entry.metadata?.["qualifiedName"] === pathStr ||
      entry.metadata?.["fqn"] === pathStr ||
      entry.name === pathStr
    ) {
      return entry.id;
    }
  }

  for (const lid of leafCandidates) {
    const entry = host.resolveEntry(lid);
    if (!entry) continue;
    if (!entryMatchesDomain(entry, searchDomain)) {
      continue;
    }
    return entry.id;
  }

  return null;
}

/**
 * Returns all cross-domain counterpart `SymbolId`s bound to `symbolId`.
 */
export function crossDomainBindingOnEngine(host: PolyglotResolutionHost, symbolId: SymbolId): SymbolId[] {
  const entry = host.resolveEntry(symbolId);
  if (!entry) return [];

  const domain = getSymbolDomain(symbolId) || (entry.language ? getLanguageDomainId(entry.language) : 0);
  const entryLang = entry.language?.toLowerCase() ?? "";
  const results = new Set<SymbolId>();

  if (host.correspondenceSlotMap && host.correspondenceSlotMap.has(symbolId)) {
    const slot = host.correspondenceSlotMap.get(symbolId)!;
    const peers = host.correspondenceSlotToSymbols?.get(slot);
    if (peers) {
      for (const otherId of peers) {
        if (otherId !== symbolId) results.add(otherId);
      }
    } else {
      for (const [otherId, otherSlot] of host.correspondenceSlotMap.entries()) {
        if (otherSlot === slot && otherId !== symbolId) {
          results.add(otherId);
        }
      }
    }
    if (host.correspondenceIndex && typeof host.correspondenceIndex.getRecord === "function") {
      const rec = host.correspondenceIndex.getRecord(slot);
      if (rec && !rec.isRemoved && rec.domainNodes) {
        for (const nodeId of Object.values(rec.domainNodes) as number[]) {
          if (typeof nodeId === "number" && nodeId !== symbolId && host.resolveEntry(nodeId)) {
            results.add(nodeId);
          }
        }
      }
    }
  }

  if (
    host.correspondenceIndex &&
    typeof host.correspondenceIndex.resolveOrRegisterDomain === "function" &&
    (typeof host.correspondenceIndex.findSlotsByDomainNode === "function" ||
      typeof host.correspondenceIndex.findThreadsByDomainNode === "function") &&
    entryLang
  ) {
    const normalizedLang = entryLang === "sysml" ? "sysml2" : entryLang;
    const hgDom = host.correspondenceIndex.resolveOrRegisterDomain(normalizedLang);
    const slots: number[] =
      typeof host.correspondenceIndex.findSlotsByDomainNode === "function"
        ? (host.correspondenceIndex.findSlotsByDomainNode(hgDom, symbolId) ?? [])
        : typeof host.correspondenceIndex.findThreadsByDomainNode === "function"
          ? (host.correspondenceIndex.findThreadsByDomainNode(hgDom, symbolId) ?? [])
          : [];
    for (const slot of slots) {
      const rec = host.correspondenceIndex.getRecord?.(slot);
      if (rec && !rec.isRemoved && rec.domainNodes) {
        for (const nodeId of Object.values(rec.domainNodes) as number[]) {
          if (typeof nodeId === "number" && nodeId !== symbolId && host.resolveEntry(nodeId)) {
            results.add(nodeId);
          }
        }
      }
    }
  }

  const meta = entry.metadata;
  if (meta) {
    const candidates = [
      meta["thread"],
      meta["counterpart"],
      meta["implements"],
      meta["cadBinding"],
      meta["crossDomainBinding"],
    ].filter(Boolean);

    for (const cand of candidates) {
      if (typeof cand === "number") {
        results.add(cand);
      } else if (typeof cand === "string") {
        const resolved = resolvePolyglotSymbolOnEngine(host, cand);
        if (resolved !== null && resolved !== symbolId) {
          results.add(resolved);
        }
      }
    }
  }

  if (!host.correspondenceSlotMap && entry.name && entry.parentId === null) {
    const nameMatches = host.index.byName.get(entry.name) || [];
    for (const otherId of nameMatches) {
      if (otherId === symbolId) continue;
      const otherEntry = host.resolveEntry(otherId);
      if (!otherEntry || otherEntry.parentId !== null) continue;
      const otherDomain =
        getSymbolDomain(otherId) || (otherEntry.language ? getLanguageDomainId(otherEntry.language) : 0);
      const isDifferentLang =
        entryLang && otherEntry.language ? entryLang !== otherEntry.language.toLowerCase() : otherDomain !== domain;
      if (isDifferentLang) {
        results.add(otherId);
      }
    }
  }

  return Array.from(results);
}
