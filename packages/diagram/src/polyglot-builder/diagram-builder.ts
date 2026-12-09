// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  applySolderDotsAndStemLines,
  buildCompositionAndAssociationEdges,
  buildConfiguredEdges,
  buildTypingAndSpecializationEdges,
  enrichNodesWithSourceLocations,
  populateParentChildrenLists,
  sanitizeDiagramEdges,
  synthesizePseudoStateNodes,
} from "./edge-builder.js";
import { buildPolyglotNodes } from "./node-builder.js";
import { alignUndirectedTargetPorts, attachChildSymbolPorts, inheritPartUsagePorts } from "./port-meta.js";
import {
  collectFilteredSymbols,
  DEFAULT_DEFINITION_KINDS,
  DEFAULT_PORT_KINDS,
  DEFAULT_STANDALONE_CHILD_KINDS,
  DEFAULT_STRUCTURAL_KINDS,
  DEFAULT_TYPING_RULES,
  DEFAULT_USAGE_KINDS,
  resolveProjectionConfig,
} from "./projections.js";
import type {
  GraphicsConfig,
  PolyglotDiagramData,
  PolyglotDiagramEdge,
  PolyglotDiagramOptions,
  PolyglotProjectionConfig,
  ScopeResolver,
  SymbolEntry,
  SymbolId,
  SymbolIndex,
} from "./types.js";

/**
 * Builds an X6-compatible diagram from a SymbolIndex and a GraphicsConfig lookup.
 *
 * @param index        The unified symbol index (from UnifiedWorkspace.getIndex()).
 * @param gfxConfig    Maps symbol kind → GraphicsConfig (from generated graphics_config.ts).
 * @param resourceId   Optional resource URI to limit scope to symbols from one document.
 * @param resolver     Optional ScopeResolver for resolving edge source/target via the scope graph.
 * @param diagramType  Optional projection/diagram type name (default: "All").
 * @param customProjectionsOrOptions Optional map of custom DSL projection configs or PolyglotDiagramOptions.
 */
export function buildPolyglotDiagram(
  index: SymbolIndex,
  gfxConfig: Record<string, GraphicsConfig>,
  resourceId?: string,
  resolver?: ScopeResolver,
  diagramType = "All",
  customProjectionsOrOptions?: Record<string, PolyglotProjectionConfig> | PolyglotDiagramOptions,
): PolyglotDiagramData {
  const opts: PolyglotDiagramOptions =
    customProjectionsOrOptions && "customProjections" in customProjectionsOrOptions
      ? (customProjectionsOrOptions as PolyglotDiagramOptions)
      : { customProjections: customProjectionsOrOptions as Record<string, PolyglotProjectionConfig> | undefined };

  const { projectionsMap, normalizedDiagramType, activeProjection } = resolveProjectionConfig(index, diagramType, opts);

  const edges: PolyglotDiagramEdge[] = [];
  const allSymbols = collectFilteredSymbols(index, normalizedDiagramType, activeProjection, resourceId);
  const symbolIdToNodeId = new Map<SymbolId, string>();

  const typingRules = new Set(opts.typingRules ?? DEFAULT_TYPING_RULES);
  const USAGE_KINDS = new Set(opts.usageKinds ?? DEFAULT_USAGE_KINDS);
  const DEFINITION_KINDS = new Set(opts.definitionKinds ?? DEFAULT_DEFINITION_KINDS);
  const STRUCTURAL_KINDS = new Set(opts.structuralKinds ?? DEFAULT_STRUCTURAL_KINDS);

  const compartmentsByParent = new Map<SymbolId, SymbolEntry[]>();
  const fullyAbsorbed = new Set<SymbolId>();

  const groupKinds = new Set<string>();
  for (const [kind, cfg] of Object.entries(gfxConfig)) {
    if (cfg.role === "group") groupKinds.add(kind);
  }
  if (activeProjection?.groupRules) {
    for (const r of activeProjection.groupRules) groupKinds.add(r);
  }

  const STANDALONE_CHILD_KINDS = new Set(opts.standaloneKinds ?? DEFAULT_STANDALONE_CHILD_KINDS);
  if (activeProjection?.standaloneRules) {
    for (const r of activeProjection.standaloneRules) STANDALONE_CHILD_KINDS.add(r);
  }

  const STATE_BUBBLE_KINDS = new Set<string>(activeProjection?.stateBubbleRules ?? []);
  const CONTROL_NODE_KINDS = new Set<string>(activeProjection?.controlNodeRules ?? []);

  const PORT_KINDS = new Set(opts.portKinds ?? DEFAULT_PORT_KINDS);
  for (const [kind, cfg] of Object.entries(gfxConfig)) {
    if (cfg?.role === "port") {
      PORT_KINDS.add(kind);
    }
  }
  for (const pk of PORT_KINDS) {
    STANDALONE_CHILD_KINDS.add(pk);
  }

  for (const sym of allSymbols) {
    if (sym.parentId === null) continue;
    const parentSym = index.symbols.get(sym.parentId);
    if (!parentSym) continue;
    if (!STRUCTURAL_KINDS.has(parentSym.ruleName)) continue;
    if (STANDALONE_CHILD_KINDS.has(sym.ruleName)) continue;

    const list = compartmentsByParent.get(sym.parentId) ?? [];
    list.push(sym);
    compartmentsByParent.set(sym.parentId, list);
    fullyAbsorbed.add(sym.id);
  }

  // First pass: create nodes for all symbols with graphics configs
  const { nodes, actualNodeIds } = buildPolyglotNodes({
    allSymbols,
    index,
    gfxConfig,
    PORT_KINDS,
    STRUCTURAL_KINDS,
    USAGE_KINDS,
    STATE_BUBBLE_KINDS,
    CONTROL_NODE_KINDS,
    groupKinds,
    typingRules,
    compartmentsByParent,
    fullyAbsorbed,
    symbolIdToNodeId,
    resolver,
  });

  // Build a parentId → ref-entry children map by scanning ALL symbols
  const refChildrenByParent = new Map<SymbolId, SymbolEntry[]>();
  for (const entry of index.symbols.values()) {
    if (entry.parentId === null) continue;
    if (resolver && resolver.isDeclaration(entry)) continue;
    const list = refChildrenByParent.get(entry.parentId) ?? [];
    list.push(entry);
    refChildrenByParent.set(entry.parentId, list);
  }

  const resolveEntryTargets = (refEntry: SymbolEntry): SymbolEntry[] => {
    if (resolver) return resolver.resolve(refEntry);
    if (!refEntry.name) return [];
    const res: SymbolEntry[] = [];
    for (const s of index.symbols.values()) {
      if ((s.name === refEntry.name || s.id === refEntry.name) && s.id !== refEntry.id) {
        res.push(s);
      }
    }
    return res;
  };

  // Create X6 port items for child port symbols & inherit ports from type definitions
  attachChildSymbolPorts(
    allSymbols,
    index,
    nodes,
    symbolIdToNodeId,
    gfxConfig,
    PORT_KINDS,
    STRUCTURAL_KINDS,
    opts,
    resolver,
  );
  inheritPartUsagePorts(
    allSymbols,
    index,
    nodes,
    symbolIdToNodeId,
    gfxConfig,
    PORT_KINDS,
    refChildrenByParent,
    resolveEntryTargets,
  );

  // Second pass: create edges
  buildConfiguredEdges(allSymbols, index, symbolIdToNodeId, actualNodeIds, gfxConfig, edges, resolver);
  alignUndirectedTargetPorts(nodes, edges);
  buildCompositionAndAssociationEdges(allSymbols, index, symbolIdToNodeId, STRUCTURAL_KINDS, edges, nodes);
  buildTypingAndSpecializationEdges(
    allSymbols,
    nodes,
    symbolIdToNodeId,
    USAGE_KINDS,
    DEFINITION_KINDS,
    refChildrenByParent,
    resolveEntryTargets,
    opts,
    edges,
  );

  // Compute a bounding coordinate system from node count
  const gridSize = Math.ceil(Math.sqrt(nodes.length));
  const csWidth = Math.max(gridSize * 250, 500);
  const csHeight = Math.max(gridSize * 150, 400);

  populateParentChildrenLists(nodes);
  synthesizePseudoStateNodes(activeProjection, actualNodeIds, nodes, edges);
  enrichNodesWithSourceLocations(nodes, index, symbolIdToNodeId);

  const availableViews = Object.entries(projectionsMap).map(([id, p]) => ({
    id,
    label: p.label || id,
    description: p.description,
  }));

  applySolderDotsAndStemLines(opts, nodes, edges);
  const sanitizedEdges = sanitizeDiagramEdges(nodes, edges, index);

  return {
    nodes,
    edges: sanitizedEdges,
    coordinateSystem: {
      x: -csWidth / 2,
      y: -csHeight / 2,
      width: csWidth,
      height: csHeight,
      grid: {
        type: "dot",
        x: 10,
        y: 10,
        visible: true,
      },
      axesStyle: {
        visible: false,
      },
      boundsStyle: {
        visible: false,
      },
    },
    diagramBackground: null,
    diagramType,
    layout: activeProjection?.defaultLayout,
    availableViews,
  };
}
