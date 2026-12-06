// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Source-Level Metadata Enricher & Lightweight Polyglot Extractor.
 *
 * Extracts topology (`connect`), units (`unit="..."` / `[unit]`), requirement links
 * (`satisfy` / `verify`), behavioral allocations (`perform action`), and 4D occurrence
 * kinds (`timeslice` / `snapshot`) from raw source text to enrich `SymbolIndex` metadata
 * before BFO/IOF projection, and discovers cross-language `@twin` or matching-name threads.
 */

import type { HypergraphBridgeElement, HypergraphThreadBridgeInput } from "./hypergraph_bridge.js";
import type { OntologySymbolEntry, OntologySymbolIndex } from "./symbol-types.js";

function cloneSymbolIndex(symbolIndex: OntologySymbolIndex): OntologySymbolIndex {
  const symbols = new Map<number, OntologySymbolEntry>();
  for (const [id, entry] of symbolIndex.symbols.entries()) {
    symbols.set(id, {
      ...entry,
      exports: [...(entry.exports ?? [])],
      inherits: [...(entry.inherits ?? [])],
      metadata: { ...(entry.metadata ?? {}) },
    });
  }
  return {
    symbols,
    byName: new Map(Array.from(symbolIndex.byName.entries(), ([k, v]) => [k, [...v]])),
    childrenOf: new Map(Array.from(symbolIndex.childrenOf.entries(), ([k, v]) => [k, [...v]])),
    symbolsByResource: symbolIndex.symbolsByResource
      ? new Map(Array.from(symbolIndex.symbolsByResource.entries(), ([k, v]) => [k, [...v]]))
      : undefined,
    lastChangedIds: symbolIndex.lastChangedIds ? new Set(symbolIndex.lastChangedIds) : undefined,
  };
}

function findBestMatchingEntry(symbolIndex: OntologySymbolIndex, targetName: string): OntologySymbolEntry | undefined {
  const clean = targetName.trim();
  const short = clean.includes(".") ? clean.split(".").pop()!.trim() : clean;
  for (const entry of symbolIndex.symbols.values()) {
    if (entry.name === clean || entry.name === short) {
      return entry;
    }
  }
  return undefined;
}

function getQualifiedName(symbolIndex: OntologySymbolIndex, entry: OntologySymbolEntry): string {
  if (entry.parentId !== null) {
    const parent = symbolIndex.symbols.get(entry.parentId);
    if (parent && parent.name && !entry.name.startsWith(parent.name)) {
      return `${parent.name}.${entry.name}`;
    }
  }
  return entry.name;
}

function appendMetaList(meta: Record<string, unknown>, key: string, val: string): void {
  const existing = meta[key];
  if (Array.isArray(existing)) {
    if (!existing.includes(val)) existing.push(val);
  } else if (typeof existing === "string" && existing.length > 0) {
    if (existing !== val) meta[key] = [existing, val];
  } else {
    meta[key] = [val];
  }
}

function addSyntheticPortOrEntry(
  idx: OntologySymbolIndex,
  name: string,
  kind: string,
  ruleName: string,
  metadata: Record<string, unknown>,
  nextIdRef: { value: number },
): OntologySymbolEntry {
  const existing = findBestMatchingEntry(idx, name);
  if (existing) {
    Object.assign(existing.metadata, metadata);
    return existing;
  }
  while (idx.symbols.has(nextIdRef.value)) nextIdRef.value++;
  const id = nextIdRef.value++;
  const entry: OntologySymbolEntry = {
    id,
    kind,
    name,
    ruleName,
    namePath: "name",
    startOffset: 0,
    endOffset: 0,
    parentId: null,
    exports: [],
    inherits: [],
    metadata,
    fieldName: null,
  };
  idx.symbols.set(id, entry);
  idx.byName.set(name, [...(idx.byName.get(name) ?? []), id]);
  idx.childrenOf.set(null, [...(idx.childrenOf.get(null) ?? []), id]);
  return entry;
}

function inferModelicaConnectorDomain(typeName: string): string | undefined {
  const lc = typeName.toLowerCase();
  if (lc.includes("pin") || lc.includes("plug") || lc.includes("wire") || lc.includes("electrical")) {
    return "electrical";
  }
  if (lc.includes("heat") || lc.includes("thermal")) return "thermal";
  if (lc.includes("flange") || lc.includes("rotational")) return "rotational";
  if (lc.includes("translational")) return "translational";
  if (lc.includes("fluid") || lc.includes("hydraulic")) return "hydraulic";
  if (lc.includes("pneumatic")) return "pneumatic";
  if (lc.includes("realinput") || lc.includes("realoutput") || lc.includes("booleaninput") || lc.includes("signal")) {
    return "signal";
  }
  return undefined;
}

/**
 * Semantic metadata fields extracted natively during WASM CST symbol indexing
 * (e.g., Modelica, SysML v2) to bypass regex-based source enrichment.
 */
export interface CstSemanticMetadataFields {
  readonly unit?: string | undefined;
  readonly physicalDomain?: string | undefined;
  readonly connectedTo?: string | readonly string[] | undefined;
  readonly satisfies?: string | readonly string[] | undefined;
  readonly verifies?: string | readonly string[] | undefined;
  readonly temporalKind?: "timeslice" | "snapshot" | undefined;
}

/**
 * Returns `true` in O(1) if `index` is already natively CST-enriched
 * (`metadata._cstEnriched === true` on the first or first top-level symbol entry).
 */
export function isSymbolIndexCstEnriched(index: OntologySymbolIndex): boolean {
  const first = index.symbols.values().next();
  if (!first.done && first.value.metadata["_cstEnriched"] === true) {
    return true;
  }
  const topLevelIds = index.childrenOf.get(null);
  if (topLevelIds && topLevelIds.length > 0) {
    const topId = topLevelIds[0];
    if (topId !== undefined) {
      const topEntry = index.symbols.get(topId);
      if (topEntry?.metadata["_cstEnriched"] === true) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Marks all symbol entries in `index` as natively CST-enriched (`metadata._cstEnriched = true`)
 * so `enrichSymbolIndexFromSource` bypasses regex passes in O(1).
 */
export function markSymbolIndexCstEnriched(index: OntologySymbolIndex): OntologySymbolIndex {
  for (const entry of index.symbols.values()) {
    entry.metadata["_cstEnriched"] = true;
  }
  return index;
}

/**
 * Stamps semantic metadata extracted natively from a WASM CST onto a `SymbolEntry`
 * so `source_enricher.ts` regex passes can be bypassed completely.
 */
export function applyCstSemanticMetadata(entry: OntologySymbolEntry, cstFields: CstSemanticMetadataFields): void {
  const meta = entry.metadata;
  if (cstFields.unit !== undefined && cstFields.unit.length > 0) {
    meta["unit"] = cstFields.unit;
  }
  if (cstFields.physicalDomain !== undefined && cstFields.physicalDomain.length > 0) {
    meta["physicalDomain"] = cstFields.physicalDomain;
  }
  if (cstFields.connectedTo !== undefined) {
    const items = typeof cstFields.connectedTo === "string" ? [cstFields.connectedTo] : cstFields.connectedTo;
    for (const item of items) {
      if (item.length > 0) appendMetaList(meta, "connectedTo", item);
    }
  }
  if (cstFields.satisfies !== undefined) {
    const items = typeof cstFields.satisfies === "string" ? [cstFields.satisfies] : cstFields.satisfies;
    for (const item of items) {
      if (item.length > 0) appendMetaList(meta, "satisfies", item);
    }
  }
  if (cstFields.verifies !== undefined) {
    const items = typeof cstFields.verifies === "string" ? [cstFields.verifies] : cstFields.verifies;
    for (const item of items) {
      if (item.length > 0) appendMetaList(meta, "verifies", item);
    }
  }
  if (cstFields.temporalKind !== undefined) {
    meta["temporalKind"] = cstFields.temporalKind;
    meta["occurrenceKind"] = cstFields.temporalKind;
  }
  meta["_cstEnriched"] = true;
}

/**
 * Enriches an existing `SymbolIndex` non-destructively with topology, unit, requirement,
 * behavioral allocation, and 4D occurrence metadata parsed from `sourceText`.
 *
 * Returns `symbolIndex` immediately in O(1) if it is already natively CST-enriched.
 */
export function enrichSymbolIndexFromSource(
  symbolIndex: OntologySymbolIndex,
  sourceText: string,
  langId: string,
): OntologySymbolIndex {
  if (!sourceText || isSymbolIndexCstEnriched(symbolIndex)) return symbolIndex;
  const enriched = cloneSymbolIndex(symbolIndex);
  const lang = langId.toLowerCase();
  let maxId = 10_000;
  for (const id of enriched.symbols.keys()) {
    if (id >= maxId) maxId = id + 1;
  }
  const nextIdRef = { value: maxId };

  if (lang === "modelica" || lang === "mo") {
    // 1. Modelica connector instances & typeName/physicalDomain
    const connRe =
      /\b([A-Za-z0-9_.]+(?:Pin|PositivePin|NegativePin|HeatPort|Flange_a|Flange_b|FluidPort|RealInput|RealOutput|BooleanInput|BooleanOutput)(?:_[A-Za-z0-9_]+)?)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g;
    for (const m of sourceText.matchAll(connRe)) {
      const typeName = m[1];
      const varName = m[2];
      if (!typeName || !varName) continue;
      const domain = inferModelicaConnectorDomain(typeName);
      const entry = findBestMatchingEntry(enriched, varName);
      if (entry) {
        entry.metadata["isPort"] = true;
        entry.metadata["typeName"] = entry.metadata["typeName"] ?? typeName;
        if (domain && !entry.metadata["physicalDomain"]) {
          entry.metadata["physicalDomain"] = domain;
        }
      }
    }

    // 2. Modelica unit="..."
    const unitRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\([^)]*\bunit\s*=\s*"([^"]+)"[^)]*\)/g;
    for (const m of sourceText.matchAll(unitRe)) {
      const name = m[1];
      const unit = m[2];
      if (!name || !unit) continue;
      const entry = findBestMatchingEntry(enriched, name);
      if (entry && !entry.metadata["unit"]) {
        entry.metadata["unit"] = unit;
      }
    }

    // 3. Modelica connect(lhs, rhs);
    const connectRe = /\bconnect\s*\(\s*([A-Za-z_][A-Za-z0-9_.]*)\s*,\s*([A-Za-z_][A-Za-z0-9_.]*)\s*\)\s*;/g;
    for (const m of sourceText.matchAll(connectRe)) {
      const lhs = m[1];
      const rhs = m[2];
      if (!lhs || !rhs) continue;
      const lhsEntry = findBestMatchingEntry(enriched, lhs);
      const rhsEntry = findBestMatchingEntry(enriched, rhs);
      const rhsRef = rhsEntry ? getQualifiedName(enriched, rhsEntry) : rhs;
      if (lhsEntry) {
        appendMetaList(lhsEntry.metadata, "connectedTo", rhsRef);
      } else {
        addSyntheticPortOrEntry(
          enriched,
          lhs,
          "Port",
          "connect_endpoint",
          { isPort: true, connectedTo: [rhsRef] },
          nextIdRef,
        );
      }
    }
  } else if (lang === "sysml2" || lang === "sysml") {
    // 1. SysML v2 [unit] on attribute / port
    const bracketUnitRe = /\b(?:attribute|port)\s+([A-Za-z_][A-Za-z0-9_]*)\b[^;{}\n]*\[([^\]]+)\]/g;
    for (const m of sourceText.matchAll(bracketUnitRe)) {
      const name = m[1];
      const unit = m[2]?.trim();
      if (!name || !unit) continue;
      const entry = findBestMatchingEntry(enriched, name);
      if (entry && !entry.metadata["unit"]) {
        entry.metadata["unit"] = unit;
      }
    }

    // 2. satisfy <req> by <comp>;
    const satisfyRe = /\bsatisfy\s+(?:requirement\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s+by\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/g;
    for (const m of sourceText.matchAll(satisfyRe)) {
      const req = m[1];
      const comp = m[2];
      if (!req || !comp) continue;
      const compEntry = findBestMatchingEntry(enriched, comp);
      const reqEntry = findBestMatchingEntry(enriched, req);
      const reqRef = reqEntry ? getQualifiedName(enriched, reqEntry) : req;
      const compRef = compEntry ? getQualifiedName(enriched, compEntry) : comp;
      if (compEntry) {
        appendMetaList(compEntry.metadata, "satisfies", reqRef);
      }
      if (reqEntry) {
        // Record reverse link so SHACL RequirementTraceabilityShape sees `iof:satisfies` on the requirement node
        appendMetaList(reqEntry.metadata, "satisfies", compRef);
      }
    }

    // 3. verify <req> by <verif>;
    const verifyRe = /\bverify\s+(?:requirement\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s+by\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/g;
    for (const m of sourceText.matchAll(verifyRe)) {
      const req = m[1];
      const verif = m[2];
      if (!req || !verif) continue;
      const verifEntry = findBestMatchingEntry(enriched, verif);
      const reqEntry = findBestMatchingEntry(enriched, req);
      const reqRef = reqEntry ? getQualifiedName(enriched, reqEntry) : req;
      if (verifEntry) {
        appendMetaList(verifEntry.metadata, "verifies", reqRef);
      }
    }

    // 4. perform action <act>;
    const performRe = /\bperform\s+action\s+([A-Za-z_][A-Za-z0-9_.]*)\s*[;{]/g;
    for (const m of sourceText.matchAll(performRe)) {
      const act = m[1];
      if (!act) continue;
      const actEntry = findBestMatchingEntry(enriched, act);
      if (actEntry && actEntry.parentId !== null) {
        const parent = enriched.symbols.get(actEntry.parentId);
        if (parent) {
          parent.metadata["performs"] = getQualifiedName(enriched, actEntry);
        }
      }
    }

    // 5. timeslice <name> / snapshot <name>
    const occRe = /\b(timeslice|snapshot)\s+([A-Za-z_][A-Za-z0-9_]*)\b/g;
    for (const m of sourceText.matchAll(occRe)) {
      const kind = m[1];
      const name = m[2];
      if (!kind || !name) continue;
      const entry = findBestMatchingEntry(enriched, name);
      if (entry) {
        entry.metadata["occurrenceKind"] = kind;
      } else {
        addSyntheticPortOrEntry(
          enriched,
          name,
          kind === "snapshot" ? "Snapshot" : "Timeslice",
          `${kind}_usage`,
          { occurrenceKind: kind },
          nextIdRef,
        );
      }
    }

    // 6. connect <a.p> to <b.q>;
    const sysmlConnectRe = /\bconnect\s+([A-Za-z_][A-Za-z0-9_.]*)\s+to\s+([A-Za-z_][A-Za-z0-9_.]*)\s*;/g;
    for (const m of sourceText.matchAll(sysmlConnectRe)) {
      const lhs = m[1];
      const rhs = m[2];
      if (!lhs || !rhs) continue;
      const lhsEntry = findBestMatchingEntry(enriched, lhs);
      const rhsEntry = findBestMatchingEntry(enriched, rhs);
      const rhsRef = rhsEntry ? getQualifiedName(enriched, rhsEntry) : rhs;
      if (lhsEntry) {
        appendMetaList(lhsEntry.metadata, "connectedTo", rhsRef);
      } else {
        addSyntheticPortOrEntry(
          enriched,
          lhs,
          "Port",
          "connection_endpoint",
          { isPort: true, connectedTo: [rhsRef] },
          nextIdRef,
        );
      }
    }
  }

  return enriched;
}

/**
 * Lightweight regex-based symbol extractor for polyglot CLI ontology auditing when a
 * dedicated WASM parser is not loaded for a file format (SPICE, URDF, STEP, SBML, PSCAD, IFC).
 */
export function extractLightweightSymbolIndexFromSource(
  sourceText: string,
  langId: string,
  uri?: string,
): OntologySymbolIndex {
  const symbols = new Map<number, OntologySymbolEntry>();
  const byName = new Map<string, number[]>();
  const childrenOf = new Map<number | null, number[]>();
  let nextId = 1;

  const pushEntry = (name: string, kind: string, ruleName: string, metadata: Record<string, unknown> = {}) => {
    const id = nextId++;
    symbols.set(id, {
      id,
      kind,
      name,
      ruleName,
      namePath: "name",
      startOffset: 0,
      endOffset: 0,
      parentId: null,
      exports: [],
      inherits: [],
      metadata,
      fieldName: null,
      resourceId: uri,
    });
    byName.set(name, [...(byName.get(name) ?? []), id]);
    childrenOf.set(null, [...(childrenOf.get(null) ?? []), id]);
  };

  const lang = langId.toLowerCase();
  if (lang === "spice") {
    for (const m of sourceText.matchAll(/^\s*\.subckt\s+([A-Za-z_][A-Za-z0-9_]*)\s*([^\n]*)/gim)) {
      if (m[1]) pushEntry(m[1], "Subckt", "subcircuit_definition");
    }
    for (const m of sourceText.matchAll(/^\s*([RCLDMQX][A-Za-z0-9_]*)\s+([^\n]+)/gim)) {
      if (m[1]) pushEntry(m[1], "Component", "spice_component");
    }
  } else if (lang === "urdf") {
    for (const m of sourceText.matchAll(/<robot\b[^>]*name=["']([^"']+)["']/gi)) {
      if (m[1]) pushEntry(m[1], "Robot", "robot_definition");
    }
    for (const m of sourceText.matchAll(/<link\b[^>]*name=["']([^"']+)["']/gi)) {
      if (m[1]) pushEntry(m[1], "Link", "urdf_link");
    }
    for (const m of sourceText.matchAll(/<joint\b[^>]*name=["']([^"']+)["'][^>]*type=["']([^"']+)["']/gi)) {
      if (m[1]) pushEntry(m[1], "Joint", "urdf_joint", { jointType: m[2] });
    }
  } else if (lang === "step") {
    for (const m of sourceText.matchAll(
      /#\d+\s*=\s*(PRODUCT|MANIFOLD_SOLID_BREP|ADVANCED_BREP_SHAPE_REPRESENTATION|NEXT_ASSEMBLY_USAGE_OCCURRENCE)\s*\(\s*'([^']*)'/gi,
    )) {
      const entityType = m[1]?.toUpperCase() ?? "";
      const name = m[2]?.trim();
      if (!name) continue;
      const kind = entityType.includes("ASSEMBLY") || entityType === "PRODUCT" ? "Assembly" : "Solid";
      pushEntry(name, kind, "step_entity");
    }
  } else if (lang === "sbml") {
    for (const m of sourceText.matchAll(/<species\b[^>]*id=["']([^"']+)["']/gi)) {
      if (m[1]) pushEntry(m[1], "Species", "species_definition");
    }
    for (const m of sourceText.matchAll(/<reaction\b[^>]*id=["']([^"']+)["']/gi)) {
      if (m[1]) pushEntry(m[1], "Reaction", "reaction_definition");
    }
    for (const m of sourceText.matchAll(/<compartment\b[^>]*id=["']([^"']+)["']/gi)) {
      if (m[1]) pushEntry(m[1], "Compartment", "compartment_definition");
    }
  } else if (lang === "pscad") {
    for (const m of sourceText.matchAll(
      /<(Component|Bus|Node|Transformer|Generator|Breaker)\b[^>]*Name=["']([^"']+)["']/gi,
    )) {
      if (m[1] && m[2]) pushEntry(m[2], m[1], "pscad_component");
    }
  } else if (lang === "ifc") {
    for (const m of sourceText.matchAll(/#\d+\s*=\s*(IFC[A-Z0-9_]+)\s*\([^)]*'([^']+)'/gi)) {
      if (m[1] && m[2]) pushEntry(m[2], m[1], "ifc_entity");
    }
  }

  return { symbols, byName, childrenOf };
}

/**
 * Discovers cross-language correspondence threads from explicit `@twin <lang>:<symbol>` comments
 * and matching top-level symbol names across >= 2 distinct languages.
 */
export function discoverCrossLanguageThreads(
  sources: readonly {
    langId: string;
    uri?: string | undefined;
    sourceText?: string | undefined;
    symbolIndex: OntologySymbolIndex;
  }[],
): HypergraphThreadBridgeInput[] {
  const groups = new Map<string, HypergraphBridgeElement[]>();
  let threadId = 1;

  // 1. Top-level matching symbol names across distinct languages
  for (const src of sources) {
    for (const entry of src.symbolIndex.symbols.values()) {
      if (!entry.name || entry.parentId !== null) continue;
      const key = entry.name;
      const list = groups.get(key) ?? [];
      const isClassOrDef =
        entry.kind.toLowerCase() === "class" ||
        entry.kind.toLowerCase() === "def" ||
        entry.ruleName.toLowerCase().includes("definition") ||
        entry.metadata["classKind"] !== undefined;
      if (!list.some((el) => el.langId === src.langId && el.qualifiedName === entry.name)) {
        list.push({ langId: src.langId, qualifiedName: entry.name, isClassOrDef, uri: src.uri });
      }
      groups.set(key, list);
    }

    // 2. Explicit `@twin <lang>:<symbol>` annotations in comments
    if (src.sourceText) {
      for (const m of src.sourceText.matchAll(/@twin\s+([A-Za-z0-9_-]+):([A-Za-z_][A-Za-z0-9_.]*)/g)) {
        const targetLang = m[1];
        const targetSym = m[2];
        if (!targetLang || !targetSym) continue;
        const list = groups.get(targetSym) ?? [];
        if (!list.some((el) => el.langId === targetLang && el.qualifiedName === targetSym)) {
          list.push({ langId: targetLang, qualifiedName: targetSym, isClassOrDef: true });
        }
        groups.set(targetSym, list);
      }
    }
  }

  const threads: HypergraphThreadBridgeInput[] = [];
  for (const elements of groups.values()) {
    const distinctLangs = new Set(elements.map((e) => e.langId.toLowerCase()));
    if (elements.length >= 2 && distinctLangs.size >= 2) {
      threads.push({
        threadId: threadId++,
        relation: "aligned",
        elements,
      });
    }
  }
  return threads;
}
