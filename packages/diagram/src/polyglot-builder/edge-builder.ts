// SPDX-License-Identifier: AGPL-3.0-or-later

import { computeStemLines, type PortSide } from "../port-router.js";
import { computeSolderDots, solderDotToDiagramNode } from "../solder-dots.js";
import { resolveEdgeEndpoints, resolveTemplates } from "./resolution.js";
import type {
  GraphicsConfig,
  PolyglotDiagramEdge,
  PolyglotDiagramNode,
  PolyglotDiagramOptions,
  PolyglotProjectionConfig,
  ScopeResolver,
  SymbolEntry,
  SymbolId,
  SymbolIndex,
  X6PortItem,
} from "./types.js";

function parseEndpointWithPort(id: string): string | { cell: string; port: string } {
  if (id.includes(".")) {
    const parts = id.split(".");
    const port = parts.pop()!;
    return { cell: parts.join("."), port };
  }
  return id;
}

export function buildConfiguredEdges(
  allSymbols: SymbolEntry[],
  index: SymbolIndex,
  symbolIdToNodeId: Map<SymbolId, string>,
  actualNodeIds: Set<string>,
  gfxConfig: Record<string, GraphicsConfig>,
  edges: PolyglotDiagramEdge[],
  resolver?: ScopeResolver,
): void {
  for (const sym of allSymbols) {
    const config = gfxConfig[sym.ruleName];
    if (!config || config.role !== "edge") continue;

    const edgeConfig = config.edge;
    if (!edgeConfig) continue;

    // Resolve edge source and target via the scope graph
    const { sourceId, targetId } = resolveEdgeEndpoints(sym, index, symbolIdToNodeId, gfxConfig, resolver);
    if (!sourceId || !targetId) continue;

    const sourceNodeId = sourceId.includes(".") ? sourceId.split(".")[0]! : sourceId;
    const targetNodeId = targetId.includes(".") ? targetId.split(".")[0]! : targetId;

    // Prevent rendering edges connected to nodes that were filtered out or fully absorbed
    if (!actualNodeIds.has(sourceNodeId) || !actualNodeIds.has(targetNodeId)) {
      continue;
    }

    // Resolve {{name}} templates in labels
    let resolvedLabels = edgeConfig.labels?.map((label) => {
      const resolvedAttrs = resolveTemplates(label.attrs, sym);
      if (resolvedAttrs?.["rect"]) {
        resolvedAttrs["rect"]["stroke"] = resolvedAttrs["rect"]["stroke"] || "#cbd5e1";
        resolvedAttrs["rect"]["strokeWidth"] = resolvedAttrs["rect"]["strokeWidth"] ?? 1;
        resolvedAttrs["rect"]["fill"] = resolvedAttrs["rect"]["fill"] || "#ffffff";
        resolvedAttrs["rect"]["rx"] = resolvedAttrs["rect"]["rx"] ?? 4;
        resolvedAttrs["rect"]["ry"] = resolvedAttrs["rect"]["ry"] ?? 4;
        resolvedAttrs["rect"]["refWidth"] = resolvedAttrs["rect"]["refWidth"] ?? 12;
        resolvedAttrs["rect"]["refHeight"] = resolvedAttrs["rect"]["refHeight"] ?? 6;
        resolvedAttrs["rect"]["refX"] = resolvedAttrs["rect"]["refX"] ?? -6;
        resolvedAttrs["rect"]["refY"] = resolvedAttrs["rect"]["refY"] ?? -3;
      }
      return {
        ...label,
        attrs: resolvedAttrs,
        position: label.position || { distance: 0.5, offset: -8 },
      };
    });

    // Dynamic transition labels: trigger [guard] / effect
    if (sym.ruleName === "TransitionUsage" || sym.ruleName === "SuccessionAsUsage") {
      const trigger = sym.metadata?.["trigger"] as string | undefined;
      const guard = sym.metadata?.["guard"] as string | undefined;
      const effect = sym.metadata?.["effect"] as string | undefined;

      const parts: string[] = [];
      if (trigger) parts.push(trigger.trim());
      if (guard) parts.push(`[${guard.trim()}]`);
      if (effect) parts.push(`/ ${effect.trim()}`);

      if (parts.length > 0) {
        const labelText = parts.join(" ");
        const isTransition = sym.ruleName === "TransitionUsage";
        const strokeColor = isTransition ? "#f9a825" : "#455a64";
        const bgColor = isTransition ? "#fffde7" : "#f5f5f5";

        resolvedLabels = [
          {
            attrs: {
              text: { text: labelText, fill: "#555", fontSize: 11, fontStyle: "italic" },
              rect: { fill: bgColor, stroke: strokeColor, strokeWidth: 0.5, rx: 3, ry: 3 },
            },
            position: { distance: 0.5, offset: -12 },
          },
        ];
      }
    }

    const finalSource = parseEndpointWithPort(sourceId);
    const finalTarget = parseEndpointWithPort(targetId);

    // Self-transition loop routing
    const isSelfLoop = sourceNodeId === targetNodeId;
    const edgeRouter = isSelfLoop ? "normal" : edgeConfig.router;
    const edgeVertices: { x: number; y: number }[] | undefined = undefined;

    const resolvedAttrs = resolveTemplates(edgeConfig.attrs, sym) ?? {};
    if (sym.ruleName === "ConnectionUsage" || sym.ruleName === "BindingConnectorAsUsage") {
      const parentNodeId = sym.parentId ? symbolIdToNodeId.get(sym.parentId) : undefined;
      const srcCell = typeof finalSource === "string" ? finalSource : finalSource.cell;
      const tgtCell = typeof finalTarget === "string" ? finalTarget : finalTarget.cell;
      const srcIsBoundary = parentNodeId ? srcCell === parentNodeId : !srcCell?.includes(".");
      const tgtIsBoundary = parentNodeId ? tgtCell === parentNodeId : !tgtCell?.includes(".");
      const isDelegation = srcIsBoundary !== tgtIsBoundary;
      if (isDelegation && resolvedAttrs["line"]) {
        resolvedAttrs["line"]["strokeDasharray"] = "4 2";
      }
    }

    const edgeAnimBindings: { property: string; variableName: string; transform?: string | undefined }[] = [];
    const edgeAnimCfg = edgeConfig.animation || config.animation;
    if (edgeAnimCfg?.channels && Array.isArray(edgeAnimCfg.channels)) {
      for (const ch of edgeAnimCfg.channels) {
        if (ch.attribute && ch.signal) {
          edgeAnimBindings.push({
            property: ch.attribute,
            variableName: ch.signal,
            transform: typeof ch.transform === "string" ? ch.transform : undefined,
          });
        }
      }
    }

    edges.push({
      id: `${sym.ruleName}_${sym.id}`,
      shape: edgeConfig.shape ?? "edge",
      zIndex: 20,
      source: finalSource,
      target: finalTarget,
      router: edgeRouter,
      connector: edgeConfig.connector,
      attrs: resolvedAttrs,
      labels: resolvedLabels,
      vertices: edgeVertices,
      animations: edgeAnimBindings.length > 0 ? edgeAnimBindings : undefined,
    });
  }
}

export function buildCompositionAndAssociationEdges(
  allSymbols: SymbolEntry[],
  index: SymbolIndex,
  symbolIdToNodeId: Map<SymbolId, string>,
  STRUCTURAL_KINDS: Set<string>,
  edges: PolyglotDiagramEdge[],
  nodes: PolyglotDiagramNode[] = [],
): void {
  const nodeParentById = new Map<string, string | undefined>();
  for (const n of nodes) {
    nodeParentById.set(n.id, n.parent);
  }

  // Composition edges for PartUsage/PartDefinition children
  for (const sym of allSymbols) {
    if (sym.parentId === null) continue;
    if (sym.ruleName !== "PartUsage" && sym.ruleName !== "PartDefinition") continue;

    const parentSym = index.symbols.get(sym.parentId);
    if (!parentSym || !STRUCTURAL_KINDS.has(parentSym.ruleName)) continue;

    const parentNodeId = symbolIdToNodeId.get(sym.parentId);
    const childNodeId = symbolIdToNodeId.get(sym.id);
    if (!parentNodeId || !childNodeId) continue;
    // Skip redundant self-containment arrow when child is already visually nested inside parentNodeId (e.g. IBD).
    if (nodeParentById.get(childNodeId) === parentNodeId) continue;

    edges.push({
      id: `composition_${sym.id}`,
      shape: "edge",
      zIndex: 1,
      source: parentNodeId,
      target: childNodeId,
      router: "manhattan",
      connector: "rounded",
      attrs: {
        line: {
          stroke: "#43a047",
          strokeWidth: 1.5,
          sourceMarker: {
            name: "diamond",
            width: 14,
            height: 8,
            fill: "#43a047",
          },
          targetMarker: "",
        },
      },
      labels: [],
    });
  }

  // Association edges for ActorUsage / StakeholderUsage children
  for (const sym of allSymbols) {
    if (sym.parentId === null) continue;
    if (sym.ruleName !== "ActorUsage" && sym.ruleName !== "StakeholderUsage") continue;

    const parentSym = index.symbols.get(sym.parentId);
    if (!parentSym) continue;

    const parentNodeId = symbolIdToNodeId.get(sym.parentId);
    const childNodeId = symbolIdToNodeId.get(sym.id);
    if (!parentNodeId || !childNodeId) continue;

    edges.push({
      id: `association_${sym.id}`,
      shape: "edge",
      zIndex: 1,
      source: parentNodeId,
      target: childNodeId,
      router: "manhattan",
      connector: "rounded",
      attrs: {
        line: {
          stroke: "#4a4a4a",
          strokeWidth: 1.5,
          strokeDasharray: "4 2",
          sourceMarker: "",
          targetMarker: "",
        },
      },
      labels: [],
    });
  }
}

export function buildTypingAndSpecializationEdges(
  allSymbols: SymbolEntry[],
  nodes: PolyglotDiagramNode[],
  symbolIdToNodeId: Map<SymbolId, string>,
  USAGE_KINDS: Set<string>,
  DEFINITION_KINDS: Set<string>,
  refChildrenByParent: Map<SymbolId, SymbolEntry[]>,
  resolveEntryTargets: (refEntry: SymbolEntry) => SymbolEntry[],
  opts: PolyglotDiagramOptions,
  edges: PolyglotDiagramEdge[],
): void {
  const addedTypingEdges = new Set<string>();

  // "typed-by" edges from Usages to their Definitions
  for (const sym of allSymbols) {
    if (!USAGE_KINDS.has(sym.ruleName)) continue;
    if (sym.ruleName === "PortUsage") continue;

    const usageNodeId = symbolIdToNodeId.get(sym.id);
    if (!usageNodeId || usageNodeId.includes(".")) continue;

    const refChildren = refChildrenByParent.get(sym.id) ?? [];
    for (const refEntry of refChildren) {
      const resolved = resolveEntryTargets(refEntry);
      for (const target of resolved) {
        const defNodeId = symbolIdToNodeId.get(target.id);
        if (!defNodeId || defNodeId === usageNodeId || defNodeId.includes(".")) continue;

        if (USAGE_KINDS.has(target.ruleName)) continue;

        const edgeKey = `${usageNodeId}->${defNodeId}`;
        if (addedTypingEdges.has(edgeKey)) continue;
        addedTypingEdges.add(edgeKey);

        const finalSource = parseEndpointWithPort(usageNodeId);
        const finalTarget = parseEndpointWithPort(defNodeId);

        edges.push({
          id: `typing_${sym.id}_${target.id}`,
          shape: "edge",
          zIndex: 1,
          source: finalSource,
          target: finalTarget,
          router: "manhattan",
          connector: "rounded",
          attrs: {
            line: {
              stroke: "#546e7a",
              strokeWidth: 1.5,
              strokeDasharray: "8 4",
              targetMarker: {
                name: "block",
                width: 12,
                height: 8,
              },
            },
          },
          labels: [],
        });

        // Update the usage node's label to show "name : TypeName"
        const usageNode = nodes.find((n) => n.id === usageNodeId);
        if (usageNode && target.name && sym.name) {
          const typedLabel = `${sym.name} : ${target.name}`;
          if (usageNode.attrs) {
            if (usageNode.attrs["label"]) {
              usageNode.attrs["label"]["text"] = typedLabel;
            }
          }
          const neededWidth = Math.ceil(typedLabel.length * 7.8 + 32);
          if (neededWidth > usageNode.width) {
            usageNode.width = neededWidth;
            if (usageNode.attrs) {
              if (usageNode.attrs["headerBody"] && usageNode.attrs["headerBody"]["d"]) {
                usageNode.attrs["headerBody"]["d"] =
                  `M 0 6 A 6 6 0 0 1 6 0 L ${neededWidth - 6} 0 A 6 6 0 0 1 ${neededWidth} 6 L ${neededWidth} 42 L 0 42 Z`;
              }
              for (const [k, v] of Object.entries(usageNode.attrs)) {
                if ((k === "headerSep" || k.startsWith("sep_")) && typeof v === "object" && v !== null) {
                  v["x2"] = neededWidth;
                }
              }
            }
          }
        }
      }
    }
  }

  const subclassificationRules = opts.subclassificationRules
    ? new Set(opts.subclassificationRules)
    : new Set(["OwnedSubclassification"]);
  const subsettingRules = opts.subsettingRules ? new Set(opts.subsettingRules) : new Set(["OwnedSubsetting"]);
  const redefinitionRules = opts.redefinitionRules ? new Set(opts.redefinitionRules) : new Set(["OwnedRedefinition"]);

  // Specialization edges (subclass -> superclass with UML |> hollow triangle)
  for (const sym of allSymbols) {
    if (!DEFINITION_KINDS.has(sym.ruleName)) continue;
    const subNodeId = symbolIdToNodeId.get(sym.id);
    if (!subNodeId) continue;

    const refChildren = refChildrenByParent.get(sym.id) ?? [];
    for (const refEntry of refChildren) {
      if (subclassificationRules.has(refEntry.ruleName)) {
        const resolved = resolveEntryTargets(refEntry);
        for (const superDef of resolved) {
          const superNodeId = symbolIdToNodeId.get(superDef.id);
          if (!superNodeId || superNodeId === subNodeId) continue;

          const edgeKey = `specialization_${subNodeId}->${superNodeId}`;
          if (addedTypingEdges.has(edgeKey)) continue;
          addedTypingEdges.add(edgeKey);

          edges.push({
            id: `specialization_${sym.id}_${superDef.id}`,
            shape: "edge",
            zIndex: 1,
            source: subNodeId,
            target: superNodeId,
            router: "port-orthogonal-astar",
            connector: "rounded",
            attrs: {
              line: {
                stroke: "#333333",
                strokeWidth: 1.5,
                targetMarker: {
                  name: "path",
                  d: "M 0 -8 L 14 0 L 0 8 Z",
                  fill: "#ffffff",
                  stroke: "#333333",
                },
              },
            },
            labels: [],
          });
        }
      }
    }
  }

  // Subsetting & Redefinition edges (:> and :>>)
  for (const sym of allSymbols) {
    if (!USAGE_KINDS.has(sym.ruleName)) continue;
    const usageNodeId = symbolIdToNodeId.get(sym.id);
    if (!usageNodeId) continue;

    const refChildren = refChildrenByParent.get(sym.id) ?? [];
    for (const refEntry of refChildren) {
      if (subsettingRules.has(refEntry.ruleName) || redefinitionRules.has(refEntry.ruleName)) {
        const isRedef = redefinitionRules.has(refEntry.ruleName);
        const resolved = resolveEntryTargets(refEntry);
        for (const target of resolved) {
          const targetNodeId = symbolIdToNodeId.get(target.id);
          if (!targetNodeId || targetNodeId === usageNodeId) continue;

          const edgeKey = `${isRedef ? "redefines" : "subsets"}_${usageNodeId}->${targetNodeId}`;
          if (addedTypingEdges.has(edgeKey)) continue;
          addedTypingEdges.add(edgeKey);

          edges.push({
            id: `${isRedef ? "redefines" : "subsets"}_${sym.id}_${target.id}`,
            shape: "edge",
            zIndex: 1,
            source: usageNodeId,
            target: targetNodeId,
            router: "port-orthogonal-astar",
            connector: "rounded",
            attrs: {
              line: {
                stroke: "#546e7a",
                strokeWidth: 1.5,
                strokeDasharray: "6 3",
                targetMarker: {
                  name: "classic",
                  size: 8,
                },
              },
            },
            labels: [
              {
                attrs: {
                  text: {
                    text: isRedef ? "«redefines»" : "«subsets»",
                    fill: "#546e7a",
                    fontSize: 10,
                  },
                  rect: { fill: "#f5f5f5", stroke: "none", rx: 2, ry: 2 },
                },
                position: { distance: 0.5, offset: 0 },
              },
            ],
          });
        }
      }
    }
  }
}

export function populateParentChildrenLists(nodes: PolyglotDiagramNode[]): void {
  const childrenMap = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.parent) {
      const list = childrenMap.get(node.parent) ?? [];
      list.push(node.id);
      childrenMap.set(node.parent, list);
    }
  }
  for (const node of nodes) {
    const kids = childrenMap.get(node.id);
    if (kids && kids.length > 0) {
      node.children = kids;
      node.data = { ...(node.data ?? {}), isContainer: true };
      if ((node.zIndex ?? 1) > 1) {
        node.zIndex = 1;
      }
    }
  }
}

export function synthesizePseudoStateNodes(
  activeProjection: PolyglotProjectionConfig | undefined,
  actualNodeIds: Set<string>,
  nodes: PolyglotDiagramNode[],
  edges: PolyglotDiagramEdge[],
): void {
  if (!activeProjection?.synthesizePseudoStates || edges.length === 0) return;

  const hasIncoming = new Set<string>();
  const hasOutgoing = new Set<string>();
  for (const edge of edges) {
    const src = typeof edge.source === "string" ? edge.source : edge.source.cell;
    const tgt = typeof edge.target === "string" ? edge.target : edge.target.cell;
    if (src && actualNodeIds.has(src)) hasOutgoing.add(src);
    if (tgt && actualNodeIds.has(tgt)) hasIncoming.add(tgt);
  }

  // States with no incoming transitions get an initial pseudo-state (● → state)
  const noIncoming = [...actualNodeIds].filter((id) => !hasIncoming.has(id));
  if (noIncoming.length > 0) {
    const targetId = noIncoming[0]!;
    const initialId = "__pseudo_initial__";
    const pseudoSize = 20;

    nodes.push({
      id: initialId,
      x: 0,
      y: 0,
      width: pseudoSize,
      height: pseudoSize,
      angle: 0,
      opacity: 1,
      zIndex: 10,
      markup: [{ tagName: "circle", selector: "body" }],
      attrs: {
        body: {
          r: pseudoSize / 2,
          cx: pseudoSize / 2,
          cy: pseudoSize / 2,
          fill: "#333",
          stroke: "#333",
          strokeWidth: 1,
        },
      },
      shape: "rect",
      ports: { groups: {}, items: [] },
      autoLayout: true,
    });

    edges.push({
      id: `e_initial_${targetId}`,
      shape: "edge",
      zIndex: 5,
      source: initialId,
      target: targetId,
      attrs: {
        line: {
          stroke: "#333",
          strokeWidth: 1.5,
          targetMarker: { name: "classic", size: 8 },
        },
      },
    });
  }

  // States with no outgoing transitions get a final pseudo-state (state → ◎)
  const noOutgoing = [...actualNodeIds].filter((id) => !hasOutgoing.has(id));
  if (noOutgoing.length > 0) {
    const sourceId = noOutgoing[noOutgoing.length - 1]!;
    const finalId = "__pseudo_final__";
    const pseudoSize = 24;

    nodes.push({
      id: finalId,
      x: 0,
      y: 0,
      width: pseudoSize,
      height: pseudoSize,
      angle: 0,
      opacity: 1,
      zIndex: 10,
      markup: [
        { tagName: "circle", selector: "outer" },
        { tagName: "circle", selector: "inner" },
      ],
      attrs: {
        outer: {
          r: pseudoSize / 2,
          cx: pseudoSize / 2,
          cy: pseudoSize / 2,
          fill: "none",
          stroke: "#333",
          strokeWidth: 2,
        },
        inner: {
          r: pseudoSize / 2 - 4,
          cx: pseudoSize / 2,
          cy: pseudoSize / 2,
          fill: "#333",
          stroke: "none",
        },
      },
      shape: "rect",
      ports: { groups: {}, items: [] },
      autoLayout: true,
    });

    edges.push({
      id: `e_final_${sourceId}`,
      shape: "edge",
      zIndex: 5,
      source: sourceId,
      target: finalId,
      attrs: {
        line: {
          stroke: "#333",
          strokeWidth: 1.5,
          targetMarker: { name: "classic", size: 8 },
        },
      },
    });
  }
}

export function enrichNodesWithSourceLocations(
  nodes: PolyglotDiagramNode[],
  index: SymbolIndex,
  symbolIdToNodeId: Map<SymbolId, string>,
): void {
  const nodeIdToSymbolId = new Map<string, SymbolId>();
  for (const [symId, nodeId] of symbolIdToNodeId) {
    nodeIdToSymbolId.set(nodeId, symId);
  }
  for (const node of nodes) {
    const symId = nodeIdToSymbolId.get(node.id);
    if (symId !== undefined) {
      const sym = index.symbols.get(symId);
      if (sym && node.properties) {
        if (typeof sym.startOffset === "number" && typeof sym.endOffset === "number") {
          node.properties.sourceRange = { startOffset: sym.startOffset, endOffset: sym.endOffset };
        }
        node.properties.ruleName = sym.ruleName;
      }
    }
  }
}

export function applySolderDotsAndStemLines(
  opts: PolyglotDiagramOptions,
  nodes: PolyglotDiagramNode[],
  edges: PolyglotDiagramEdge[],
): void {
  if (opts.solderDots) {
    const nodeMap = new Map<string, PolyglotDiagramNode>(nodes.map((n) => [n.id, n]));
    const portPoints: { x: number; y: number }[] = [];

    for (const n of nodes) {
      if (!n.ports?.items) continue;
      for (const p of n.ports.items) {
        if (p.args && typeof p.args.x === "number" && typeof p.args.y === "number") {
          portPoints.push({ x: (n.x ?? 0) + p.args.x, y: (n.y ?? 0) + p.args.y });
        }
      }
    }

    const resolveEndpoint = (
      endpoint:
        | string
        | {
            cell?: string | undefined;
            port?: string | undefined;
            x?: number | undefined;
            y?: number | undefined;
          }
        | undefined,
    ): { x: number; y: number } | null => {
      if (!endpoint || typeof endpoint === "string") return null;
      if (typeof endpoint.x === "number" && typeof endpoint.y === "number") {
        return { x: endpoint.x, y: endpoint.y };
      }
      if (endpoint.cell) {
        const n = nodeMap.get(endpoint.cell);
        if (!n) return null;
        if (endpoint.port && n.ports?.items) {
          const p = n.ports.items.find((item: X6PortItem) => item.id === endpoint.port);
          if (p?.args && typeof p.args.x === "number" && typeof p.args.y === "number") {
            return { x: (n.x ?? 0) + p.args.x, y: (n.y ?? 0) + p.args.y };
          }
        }
        return { x: (n.x ?? 0) + (n.width ?? 0) / 2, y: (n.y ?? 0) + (n.height ?? 0) / 2 };
      }
      return null;
    };

    const edgePaths = edges
      .map((e) => {
        const src = resolveEndpoint(e.source);
        const tgt = resolveEndpoint(e.target);
        const pts: { x: number; y: number }[] = [];
        if (src) pts.push(src);
        if (e.vertices && e.vertices.length > 0) pts.push(...e.vertices);
        if (tgt) pts.push(tgt);
        return {
          id: e.id,
          points: pts,
          color: e.attrs?.["line"]?.["stroke"] as string | undefined,
        };
      })
      .filter((e) => e.points.length >= 2);

    const dots = computeSolderDots(edgePaths, { cellSize: 40, tolerance: 3.0, portPoints });
    for (const dot of dots) {
      nodes.push(solderDotToDiagramNode(dot));
    }
  }

  if (opts.stemLines) {
    for (const n of nodes) {
      if (!n.ports?.items || n.ports.items.length === 0) continue;
      const portPoints = n.ports.items
        .filter((p): p is X6PortItem & { args: { x: number; y: number } } =>
          Boolean(p.args && typeof p.args.x === "number" && typeof p.args.y === "number"),
        )
        .map((p) => ({
          id: p.id || "port",
          x: p.args.x,
          y: p.args.y,
          side: p.group as PortSide | undefined,
        }));
      if (portPoints.length === 0) continue;

      const stems = computeStemLines({ id: n.id, x: 0, y: 0, width: n.width, height: n.height }, portPoints);
      for (const stem of stems) {
        edges.push({
          id: stem.id,
          shape: "edge",
          zIndex: 0,
          source: { cell: n.id, port: stem.portId },
          target: { cell: n.id },
          vertices: [{ x: stem.end.x, y: stem.end.y }],
          router: { name: "normal" },
          connector: { name: "normal" },
          attrs: {
            line: {
              stroke: "#94a3b8",
              strokeWidth: 1,
              strokeDasharray: "2 2",
            },
          },
          labels: [],
        });
      }
    }
  }
}

export function sanitizeDiagramEdges(
  nodes: PolyglotDiagramNode[],
  edges: PolyglotDiagramEdge[],
  index: SymbolIndex,
): PolyglotDiagramEdge[] {
  const validNodeIdSet = new Set(nodes.map((n) => n.id));
  const sanitizedEdges: PolyglotDiagramEdge[] = [];

  for (const edge of edges) {
    if (typeof edge.source === "string" && edge.source.includes(".")) {
      const parts = edge.source.split(".");
      const p = parts.pop()!;
      const c = parts.join(".");
      edge.source = { cell: c, port: p };
    } else if (typeof edge.source === "object" && edge.source?.cell && edge.source.cell.includes(".")) {
      const parts = edge.source.cell.split(".");
      const p = edge.source.port || parts.pop()!;
      const c = parts.join(".");
      edge.source = { cell: c, port: p };
    }

    if (typeof edge.target === "string" && edge.target.includes(".")) {
      const parts = edge.target.split(".");
      const p = parts.pop()!;
      const c = parts.join(".");
      edge.target = { cell: c, port: p };
    } else if (typeof edge.target === "object" && edge.target?.cell && edge.target.cell.includes(".")) {
      const parts = edge.target.cell.split(".");
      const p = edge.target.port || parts.pop()!;
      const c = parts.join(".");
      edge.target = { cell: c, port: p };
    }

    let srcCell = typeof edge.source === "string" ? edge.source : edge.source?.cell;
    let tgtCell = typeof edge.target === "string" ? edge.target : edge.target?.cell;

    if (srcCell && !validNodeIdSet.has(srcCell)) {
      const numId = srcCell.startsWith("n_") ? srcCell.slice(2) : srcCell;
      const sym = index.symbols.get(numId);
      if (sym?.parentId) {
        const parentNodeId = `n_${sym.parentId}`;
        if (validNodeIdSet.has(parentNodeId)) {
          srcCell = parentNodeId;
          if (typeof edge.source === "object") {
            edge.source.cell = parentNodeId;
          } else {
            edge.source = parentNodeId;
          }
        }
      }
    }
    if (tgtCell && !validNodeIdSet.has(tgtCell)) {
      const numId = tgtCell.startsWith("n_") ? tgtCell.slice(2) : tgtCell;
      const sym = index.symbols.get(numId);
      if (sym?.parentId) {
        const parentNodeId = `n_${sym.parentId}`;
        if (validNodeIdSet.has(parentNodeId)) {
          tgtCell = parentNodeId;
          if (typeof edge.target === "object") {
            edge.target.cell = parentNodeId;
          } else {
            edge.target = parentNodeId;
          }
        }
      }
    }

    // Drop accidental self-loops from remapping (unless intentional state transition)
    if (srcCell === tgtCell && !edge.id.startsWith("TransitionUsage") && !edge.id.startsWith("Transition_")) {
      continue;
    }

    if (srcCell && tgtCell && validNodeIdSet.has(srcCell) && validNodeIdSet.has(tgtCell)) {
      if (typeof edge.source === "object" && edge.source?.port) {
        const srcPortId = (edge.source as { port: string }).port;
        const srcNode = nodes.find((n) => n.id === srcCell);
        const hasPort = srcNode?.ports?.items?.some((p) => p.id === srcPortId);
        if (!hasPort && srcNode) {
          if (!srcNode.ports) srcNode.ports = { groups: {}, items: [] };
          if (!srcNode.ports.items) srcNode.ports.items = [];
          srcNode.ports.items.push({ id: srcPortId, group: "out" });
        }
      }
      if (typeof edge.target === "object" && edge.target?.port) {
        const tgtPortId = (edge.target as { port: string }).port;
        const tgtNode = nodes.find((n) => n.id === tgtCell);
        const hasPort = tgtNode?.ports?.items?.some((p) => p.id === tgtPortId);
        if (!hasPort && tgtNode) {
          if (!tgtNode.ports) tgtNode.ports = { groups: {}, items: [] };
          if (!tgtNode.ports.items) tgtNode.ports.items = [];
          tgtNode.ports.items.push({ id: tgtPortId, group: "in" });
        }
      }
      sanitizedEdges.push(edge);
    }
  }

  return sanitizedEdges;
}
