// SPDX-License-Identifier: AGPL-3.0-or-later

import type { InteractiveBinding } from "../interactive.js";
import type {
  GraphicsConfig,
  PolyglotDiagramNode,
  ScopeResolver,
  SymbolEntry,
  SymbolId,
  SymbolIndex,
  X6Attrs,
  X6AttrValue,
  X6Markup,
} from "./types.js";

/**
 * Extracts scalar metadata entries for a symbol's side-panel properties list.
 */
export function extractSymbolParameters(sym: SymbolEntry): { name: string; value: string }[] {
  const parameters: { name: string; value: string }[] = [];
  for (const [key, value] of Object.entries(sym.metadata || {})) {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
      parameters.push({ name: key, value: String(value) });
    }
  }
  return parameters;
}

/**
 * Walks symbol ancestry to embed a diagram node into its nearest container group.
 */
export function resolveParentGroupEmbedding(
  node: PolyglotDiagramNode,
  sym: SymbolEntry,
  index: SymbolIndex,
  groupKinds: Set<string>,
  symbolIdToNodeId: Map<SymbolId, string>,
): void {
  if (sym.parentId !== null) {
    let ancestorId: SymbolId | null = sym.parentId;
    while (ancestorId !== null) {
      const ancestorSym = index.symbols.get(ancestorId);
      if (!ancestorSym) break;
      if (groupKinds.has(ancestorSym.ruleName)) {
        const parentNodeId = symbolIdToNodeId.get(ancestorId);
        if (parentNodeId) {
          node.parent = parentNodeId;
          node.autoLayout = false;
          break;
        }
      }
      ancestorId = ancestorSym.parentId;
    }
  }
}

/**
 * Enriches a diagram node with procedural 3D gradients, bitmap/raster icons,
 * and reactive DynamicSelect animation channels.
 */
export function enrichNodePresentation(node: PolyglotDiagramNode, config: GraphicsConfig, sym: SymbolEntry): void {
  const nodeConfig = config.node;
  if (!nodeConfig) return;

  // 1. Procedural 3D Gradients
  const body = node.attrs?.["body"];
  if (body) {
    const pattern = body["fillPattern"] || config.fillPattern || nodeConfig.attrs?.["body"]?.["fillPattern"];
    if (pattern === "cylinder-horizontal" || pattern === "HorizontalCylinder") {
      body["fill"] = "url(#grad-cylinder-horizontal)";
    } else if (pattern === "cylinder-vertical" || pattern === "VerticalCylinder") {
      body["fill"] = "url(#grad-cylinder-vertical)";
    } else if (pattern === "sphere" || pattern === "Sphere") {
      body["fill"] = "url(#grad-sphere)";
    }
  }

  // 2. Icon / Bitmap Raster Asset Embedding
  const rawAttrsIcon = nodeConfig.attrs?.["icon"] as string | Record<string, X6AttrValue> | undefined;
  const iconFromAttrs =
    typeof rawAttrsIcon === "string" && rawAttrsIcon.trim().length > 0
      ? rawAttrsIcon.trim()
      : typeof rawAttrsIcon === "object" && rawAttrsIcon !== null
        ? typeof rawAttrsIcon["href"] === "string" && rawAttrsIcon["href"].trim().length > 0
          ? rawAttrsIcon["href"].trim()
          : typeof rawAttrsIcon["xlink:href"] === "string" && rawAttrsIcon["xlink:href"].trim().length > 0
            ? rawAttrsIcon["xlink:href"].trim()
            : undefined
        : undefined;

  const rawMetadataImage = sym.metadata?.["imageSource"];
  const imageSource =
    typeof rawMetadataImage === "string" && rawMetadataImage.trim().length > 0 ? rawMetadataImage.trim() : undefined;

  const rawMetadataIcon = sym.metadata?.["icon"];
  const metadataIcon =
    typeof rawMetadataIcon === "string" && rawMetadataIcon.trim().length > 0 ? rawMetadataIcon.trim() : undefined;

  const rawConfigIcon = config.icon;
  const configIcon =
    typeof rawConfigIcon === "string" && rawConfigIcon.trim().length > 0 ? rawConfigIcon.trim() : undefined;

  const rawNodeConfigIcon = nodeConfig.icon;
  const nodeConfigIcon =
    typeof rawNodeConfigIcon === "string" && rawNodeConfigIcon.trim().length > 0 ? rawNodeConfigIcon.trim() : undefined;

  const iconSrc = iconFromAttrs || imageSource || metadataIcon || configIcon || nodeConfigIcon;

  if (iconSrc) {
    if (!Array.isArray(node.markup)) {
      node.markup = node.markup ? [node.markup] : [];
    }
    if (!node.markup.some((m: X6Markup) => m.selector === "icon" || m.tagName === "image")) {
      node.markup.push({ tagName: "image", selector: "icon" });
    }
    if (!node.attrs) node.attrs = {};
    const existingIconAttrs = typeof rawAttrsIcon === "object" && rawAttrsIcon !== null ? rawAttrsIcon : {};
    node.attrs["icon"] = {
      refWidth: "24",
      refHeight: "24",
      refX: 8,
      refY: 8,
      preserveAspectRatio: "xMidYMid meet",
      ...existingIconAttrs,
      "xlink:href": iconSrc,
      href: iconSrc,
    };
    if (node.properties) {
      node.properties.icon = iconSrc;
    }
    if (node.data) {
      node.data["icon"] = iconSrc;
    }
  } else {
    // Clean up any empty or unconfigured icon markup/attrs to avoid browser image placeholder artifacts
    if (Array.isArray(node.markup)) {
      node.markup = node.markup.filter((m: X6Markup) => m.selector !== "icon" && m.tagName !== "image");
    }
    if (node.attrs && node.attrs["icon"]) {
      delete node.attrs["icon"];
    }
    if (node.properties && "icon" in node.properties) {
      delete node.properties.icon;
    }
    if (node.data && "icon" in node.data) {
      delete node.data["icon"];
    }
  }

  // 3. Reactive Dynamics & DynamicSelect Animation Channels
  const animBindings: { property: string; variableName: string; transform?: string | undefined }[] = [];
  const animCfg = nodeConfig.animation || config.animation;
  if (animCfg?.channels && Array.isArray(animCfg.channels)) {
    for (const ch of animCfg.channels) {
      if (ch.attribute && ch.signal) {
        animBindings.push({
          property: ch.attribute,
          variableName: ch.signal,
          transform: typeof ch.transform === "string" ? ch.transform : undefined,
        });
      }
    }
  }

  const dynBindings = sym.metadata?.["dynamicBindings"];
  if (Array.isArray(dynBindings)) {
    for (const b of dynBindings as { property?: string; variableName?: string; dynamicExpr?: string }[]) {
      if (b.property && b.variableName) {
        animBindings.push({
          property: b.property,
          variableName: b.variableName,
          transform: typeof b.dynamicExpr === "string" ? b.dynamicExpr : undefined,
        });
      }
    }
  }

  const metaAnims = sym.metadata?.["animations"];
  if (Array.isArray(metaAnims)) {
    for (const a of metaAnims as { property: string; variableName: string; transform?: string | undefined }[]) {
      animBindings.push(a);
    }
  }

  for (const [key, val] of Object.entries(sym.metadata || {})) {
    if (typeof val === "string" && val.includes("DynamicSelect")) {
      const dsMatch = val.match(/DynamicSelect\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)/);
      if (dsMatch) {
        animBindings.push({
          property: key,
          variableName: dsMatch[2]!.trim(),
          transform: dsMatch[2]!.trim(),
        });
      }
    }
  }

  if (animBindings.length > 0) {
    node.animations = animBindings;
  }

  const metaInteractive = sym.metadata?.["interactive"];
  if (Array.isArray(metaInteractive)) {
    node.interactive = metaInteractive as InteractiveBinding[];
  }
}

/**
 * Formats mathematical expressions with clean typographic symbols
 * for equations in constraints, calculations, and parametric blocks.
 */
export function formatMathExpression(expr: string): string {
  return expr
    .replace(/\bder\s*\(\s*([a-zA-Z0-9_]+)\s*\)/g, "d/dt($1)")
    .replace(/\s*==\s*/g, " = ")
    .replace(/\s*>=\s*/g, " ≥ ")
    .replace(/\s*<=\s*/g, " ≤ ")
    .replace(/\s*!=\s*/g, " ≠ ")
    .replace(/(\b[a-zA-Z0-9_]+|\))\s*\*\s*([a-zA-Z0-9_]+|\()/g, "$1 · $2")
    .replace(/\^2\b/g, "²")
    .replace(/\^3\b/g, "³")
    .replace(/\b(tau|omega|theta|alpha|beta|gamma|delta|lambda|pi|rho|sigma|phi)\b/gi, (match) => {
      const g: Record<string, string> = {
        tau: "τ",
        omega: "ω",
        theta: "θ",
        alpha: "α",
        beta: "β",
        gamma: "γ",
        delta: "δ",
        lambda: "λ",
        pi: "π",
        rho: "ρ",
        sigma: "σ",
        phi: "φ",
      };
      return g[match.toLowerCase()] ?? match;
    });
}

export function findNodeIdByPathOrName(
  ref: string,
  index: SymbolIndex,
  symbolIdToNodeId: Map<SymbolId, string>,
  scopeParentId: SymbolId | null,
): string | undefined {
  if (!ref) return undefined;

  // 1. Direct ID match in symbolIdToNodeId
  if (symbolIdToNodeId.has(ref)) return symbolIdToNodeId.get(ref);

  // 2. Direct name match in symbolIdToNodeId
  for (const [symId, nodeId] of symbolIdToNodeId.entries()) {
    const sym = index.symbols.get(symId);
    if (sym && sym.name === ref) return nodeId;
  }

  // 3. Dot-separated path match (e.g. "engine.power")
  if (ref.includes(".")) {
    const [partName, portName] = ref.split(".");
    for (const [symId, nodeId] of symbolIdToNodeId.entries()) {
      const sym = index.symbols.get(symId);
      if (sym && sym.name === partName) {
        return `${nodeId}.${portName}`;
      }
    }
  }

  // 4. Port on parent node
  if (scopeParentId) {
    const parentNodeId = symbolIdToNodeId.get(scopeParentId);
    if (parentNodeId) {
      return `${parentNodeId}.${ref}`;
    }
  }

  return ref;
}

/**
 * Resolves the source and target node IDs for an edge symbol.
 *
 * Strategy (in priority order):
 * 0. **Metadata endpoints**: Use edgeSym.metadata.source / target.
 * 1. **Scope graph** (preferred): Walk all descendants of the edge symbol,
 *    find ref-entry children, resolve each via the ScopeResolver to its
 *    target declaration, and map that declaration's ID to a diagram node ID.
 * 2. **Child heuristic**: Use the first two children that map to known nodes.
 * 3. **Sibling heuristic**: Use sibling nodes of the edge's parent scope.
 */
export function resolveEdgeEndpoints(
  edgeSym: SymbolEntry,
  index: SymbolIndex,
  symbolIdToNodeId: Map<SymbolId, string>,
  gfxConfig: Record<string, GraphicsConfig>,
  resolver?: ScopeResolver,
): { sourceId: string | undefined; targetId: string | undefined } {
  let sourceId: string | undefined;
  let targetId: string | undefined;

  // Strategy 0: Direct metadata endpoints (e.g. from TransitionUsage or ConnectionUsage)
  if (edgeSym.metadata?.["source"] && edgeSym.metadata?.["target"]) {
    const rawSrc = String(edgeSym.metadata["source"]);
    const rawTgt = String(edgeSym.metadata["target"]);
    sourceId = findNodeIdByPathOrName(rawSrc, index, symbolIdToNodeId, edgeSym.parentId);
    targetId = findNodeIdByPathOrName(rawTgt, index, symbolIdToNodeId, edgeSym.parentId);
    if (sourceId && targetId) return { sourceId, targetId };
  }

  // Strategy 0.5: SysML v2 ConnectionUsage / FlowUsage / FlowConnectionUsage endpoint chaining
  if (
    edgeSym.ruleName === "ConnectionUsage" ||
    edgeSym.ruleName === "FlowUsage" ||
    edgeSym.ruleName === "FlowConnectionUsage" ||
    edgeSym.ruleName === "BindingConnectorAsUsage"
  ) {
    const connKids = index.childrenOf.get(edgeSym.id) ?? [];
    const endpointPaths: string[] = [];
    for (const kidId of connKids) {
      const grandKids = index.childrenOf.get(kidId) ?? [];
      const chainNames = grandKids.map((gkId) => index.symbols.get(gkId)?.name).filter((n): n is string => Boolean(n));
      if (chainNames.length > 0) {
        endpointPaths.push(chainNames.join("."));
      } else {
        const kidSym = index.symbols.get(kidId);
        if (kidSym?.name && kidSym.name !== "OwnedReferenceSubsetting") {
          endpointPaths.push(kidSym.name);
        }
      }
    }
    if (endpointPaths.length >= 2) {
      sourceId = findNodeIdByPathOrName(endpointPaths[0]!, index, symbolIdToNodeId, edgeSym.parentId);
      targetId = findNodeIdByPathOrName(endpointPaths[1]!, index, symbolIdToNodeId, edgeSym.parentId);
      if (sourceId && targetId) return { sourceId, targetId };
    }
  }

  // Strategy 0.6: SysML v2 TransitionUsage endpoint resolution (first -> then)
  if (edgeSym.ruleName === "TransitionUsage") {
    const srcState = edgeSym.metadata?.["first"] ?? edgeSym.metadata?.["source"] ?? edgeSym.name;
    const transKids = index.childrenOf.get(edgeSym.id) ?? [];
    let tgtState = edgeSym.metadata?.["then"] ?? edgeSym.metadata?.["target"];
    if (!tgtState) {
      for (const kidId of transKids) {
        const kid = index.symbols.get(kidId);
        if (kid && (kid.ruleName === "OwnedReferenceSubsetting" || kid.ruleName === "StateUsage")) {
          tgtState = kid.name;
          break;
        }
      }
    }
    if (srcState && tgtState) {
      sourceId = findNodeIdByPathOrName(String(srcState), index, symbolIdToNodeId, edgeSym.parentId);
      targetId = findNodeIdByPathOrName(String(tgtState), index, symbolIdToNodeId, edgeSym.parentId);
      if (sourceId && targetId) return { sourceId, targetId };
    }
  }

  // Strategy 0.7: SysML v2 SatisfyRequirementUsage / VerifyRequirementUsage / RequirementVerificationUsage
  if (
    edgeSym.ruleName === "SatisfyRequirementUsage" ||
    edgeSym.ruleName === "VerifyRequirementUsage" ||
    edgeSym.ruleName === "RequirementVerificationUsage"
  ) {
    const kids = (index.childrenOf.get(edgeSym.id) ?? [])
      .map((id) => index.symbols.get(id))
      .filter((k): k is NonNullable<typeof k> => Boolean(k?.name && k.name !== k.ruleName && k.name !== "<anonymous>"));

    const hasExplicitName = Boolean(
      edgeSym.name && edgeSym.name !== edgeSym.ruleName && edgeSym.name !== "<anonymous>",
    );
    const reqName = hasExplicitName ? edgeSym.name : kids[0]?.name;
    const partName = hasExplicitName ? kids[0]?.name : kids[1]?.name;

    targetId = reqName ? findNodeIdByPathOrName(reqName, index, symbolIdToNodeId, edgeSym.parentId) : undefined;
    sourceId = partName ? findNodeIdByPathOrName(partName, index, symbolIdToNodeId, edgeSym.parentId) : undefined;
    if (!sourceId && edgeSym.parentId !== null) {
      sourceId = symbolIdToNodeId.get(edgeSym.parentId);
    }
    if (sourceId && targetId && sourceId !== targetId) return { sourceId, targetId };
  }

  // Strategy 1: Scope graph resolution
  if (resolver) {
    const refDescendants = collectRefDescendants(edgeSym.id, index, resolver);
    for (const refEntry of refDescendants) {
      const resolved = resolver.resolve(refEntry);
      for (const target of resolved) {
        const nodeId = symbolIdToNodeId.get(target.id);
        if (!nodeId) continue;
        if (!sourceId) {
          sourceId = nodeId;
        } else if (!targetId && nodeId !== sourceId) {
          targetId = nodeId;
        }
      }
      if (sourceId && targetId) break;
    }
  }

  // Strategy 2: Child heuristic (fallback)
  if (!sourceId || !targetId) {
    const children = index.childrenOf.get(edgeSym.id) ?? [];
    for (const childId of children) {
      const childSym = index.symbols.get(childId);
      if (!childSym) continue;
      const childNodeId = symbolIdToNodeId.get(childSym.id) ?? childSym.name;
      if (!sourceId) {
        sourceId = childNodeId;
      } else if (!targetId) {
        targetId = childNodeId;
      }
    }
  }

  // Strategy 3: Sibling heuristic (last resort)
  if (!sourceId || !targetId) {
    if (edgeSym.parentId !== null) {
      const siblings = index.childrenOf.get(edgeSym.parentId) ?? [];
      const nodeKindSiblings = siblings
        .map((id) => index.symbols.get(id))
        .filter((s): s is SymbolEntry => s !== undefined && gfxConfig[s.ruleName]?.role === "node")
        .map((s) => symbolIdToNodeId.get(s.id) ?? s.name);

      if (nodeKindSiblings.length >= 2) {
        sourceId = sourceId ?? nodeKindSiblings[0];
        targetId = targetId ?? nodeKindSiblings[1];
      }
    }
  }

  return { sourceId, targetId };
}

/**
 * Recursively collects all ref-entry descendants of a symbol.
 * These are the reference nodes (e.g. ConnectorEnd → OwnedReferenceSubsetting)
 * that can be resolved to their target declarations via the scope graph.
 */
export function collectRefDescendants(parentId: SymbolId, index: SymbolIndex, resolver: ScopeResolver): SymbolEntry[] {
  const results: SymbolEntry[] = [];
  const childIds = index.childrenOf.get(parentId) ?? [];
  for (const childId of childIds) {
    const child = index.symbols.get(childId);
    if (!child) continue;
    // Check if this child is a reference entry (not a declaration)
    if (!resolver.isDeclaration(child)) {
      results.push(child);
    }
    // Recurse into children (ConnectorEnd → OwnedReferenceSubsetting hierarchy)
    results.push(...collectRefDescendants(childId, index, resolver));
  }
  return results;
}

/**
 * Deeply resolves `{{name}}` template placeholders in an X6 attrs object.
 * Replaces `{{name}}` with the symbol's name, `{{kind}}` with the kind,
 * and `{{compartment}}` with the compartment text (newline-separated attribute names).
 */
export function resolveTemplates(
  attrs: X6Attrs | undefined,
  sym: SymbolEntry,
  compartmentText?: string,
): X6Attrs | undefined {
  if (!attrs) return undefined;
  const result: X6Attrs = {};
  for (const [selector, styles] of Object.entries(attrs)) {
    if (typeof styles === "object" && styles !== null) {
      const resolved: Record<string, X6AttrValue> = {};
      for (const [prop, value] of Object.entries(styles)) {
        if (typeof value === "string") {
          resolved[prop] = value
            .replace(/\{\{name\}\}/g, sym.name ?? "")
            .replace(/\{\{kind\}\}/g, sym.ruleName ?? "")
            .replace(/\{\{compartment\}\}/g, compartmentText ?? "");
        } else {
          resolved[prop] = value;
        }
      }
      result[selector] = resolved;
    } else {
      result[selector] = styles;
    }
  }
  return result;
}

/**
 * Resolves the type name for a usage symbol by finding its OwnedFeatureTyping
 * children in the index and resolving them via the scope graph.
 *
 * Falls back to the ref entry's own name (e.g., "Real") when resolution
 * fails (built-in/primitive types that aren't indexed).
 *
 * Returns the first resolved type name, or undefined if no type is found.
 */
export function resolveTypeName(
  symbolId: SymbolId,
  index: SymbolIndex,
  resolver?: ScopeResolver,
  typingRules: Set<string> = new Set(["OwnedFeatureTyping", "FeatureTyping"]),
): string | undefined {
  // Strategy 1: Check childrenOf map (fast path if populated)
  const childIds = index.childrenOf.get(symbolId) ?? [];
  for (const childId of childIds) {
    const child = index.symbols.get(childId);
    if (!child) continue;
    if (!typingRules.has(child.ruleName)) continue;

    // Try resolving via scope graph
    if (resolver) {
      const resolved = resolver.resolve(child);
      for (const target of resolved) {
        if (target.name && target.name !== "<anonymous>") {
          return target.name;
        }
      }
    }

    // Fall back to the entry's own name (e.g., "Real", "Integer")
    if (child.name && child.name !== "<anonymous>") {
      return child.name;
    }
  }

  // Strategy 2: Full scan of all symbols (handles cases where childrenOf isn't populated)
  for (const entry of index.symbols.values()) {
    if (entry.parentId !== symbolId) continue;
    if (!typingRules.has(entry.ruleName)) continue;

    // Try resolving via scope graph
    if (resolver) {
      const resolved = resolver.resolve(entry);
      for (const target of resolved) {
        if (target.name && target.name !== "<anonymous>") {
          return target.name;
        }
      }
    }

    // Fall back to the entry's own name
    if (entry.name && entry.name !== "<anonymous>") {
      return entry.name;
    }
  }

  return undefined;
}

const DECL_MODIFIERS = new Set(["parameter", "constant", "input", "output", "flow", "discrete"]);

/**
 * Non-destructive linear scanner extracting optional type and component name
 * from declaration text without regular expression backtracking (immune to ReDoS).
 */
export function extractDeclarationFromText(text: string): { compType?: string; compName?: string } {
  if (!text) return {};

  const maxLen = Math.min(text.length, 1000);
  const words: string[] = [];
  let i = 0;

  while (i < maxLen) {
    const ch = text.charCodeAt(i);
    // [a-zA-Z_]
    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95) {
      const start = i;
      while (i < maxLen) {
        const c = text.charCodeAt(i);
        if (
          (c >= 65 && c <= 90) ||
          (c >= 97 && c <= 122) ||
          (c >= 48 && c <= 57) ||
          c === 95 ||
          c === 46 // '.'
        ) {
          i++;
        } else {
          break;
        }
      }
      let word = text.slice(start, i);
      while (word.endsWith(".")) {
        word = word.slice(0, -1);
      }
      if (word.length > 0) {
        words.push(word);
      }
      if (words.length >= 8) break;
    } else {
      i++;
    }
  }

  let idx = 0;
  while (idx < words.length && DECL_MODIFIERS.has(words[idx]!)) {
    idx++;
  }

  if (idx < words.length) {
    if (idx + 1 < words.length) {
      const compType = words[idx]!;
      const compName = words[idx + 1]!.replace(/\..*$/, "");
      return { compType, compName };
    } else {
      const compName = words[idx]!.replace(/\..*$/, "");
      return { compName };
    }
  }

  return {};
}
