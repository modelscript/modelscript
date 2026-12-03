// SPDX-License-Identifier: AGPL-3.0-or-later

import type { PolyglotDiagramData, PolyglotDiagramEdge, PolyglotDiagramNode } from "@modelscript/diagram/builder";

/**
 * Supported text-based diagram export formats for SysML v2 diagrams.
 */
export type SysML2TextDiagramFormat = "mermaid" | "dot" | "plantuml" | "d2";

interface NormalizedCompartment {
  header: string;
  entries: string[];
}

interface NormalizedPort {
  name: string;
  direction?: string | undefined;
  type?: string | undefined;
  isConjugated?: boolean | undefined;
}

interface NormalizedNode {
  id: string;
  parentId?: string | undefined;
  childIds: string[];
  ruleName: string;
  label: string;
  stereotype?: string | undefined;
  compartments: NormalizedCompartment[];
  ports: NormalizedPort[];
  isInitialPseudo: boolean;
  isFinalPseudo: boolean;
  isSolderDot: boolean;
  isPackage: boolean;
  isState: boolean;
  isActor: boolean;
  isUseCase: boolean;
  isDecision: boolean;
  isForkJoin: boolean;
}

type EdgeKind =
  | "specialization"
  | "composition"
  | "association"
  | "typing"
  | "subsets"
  | "redefines"
  | "satisfy"
  | "verify"
  | "transition"
  | "delegation"
  | "connection";

interface NormalizedEdge {
  id: string;
  sourceId: string;
  sourcePort?: string | undefined;
  targetId: string;
  targetPort?: string | undefined;
  label: string;
  kind: EdgeKind;
}

interface NormalizedDiagram {
  diagramType: string;
  nodes: NormalizedNode[];
  nodeById: Map<string, NormalizedNode>;
  rootIds: string[];
  edges: NormalizedEdge[];
}

const MERMAID_RESERVED_IDS = new Set([
  "end",
  "class",
  "state",
  "subgraph",
  "graph",
  "flowchart",
  "style",
  "classdef",
  "click",
  "default",
  "direction",
  "namespace",
  "linkstyle",
  "call",
  "interpolate",
]);

const DOT_RESERVED_IDS = new Set(["node", "edge", "graph", "digraph", "subgraph", "strict"]);

const D2_RESERVED_IDS = new Set([
  "direction",
  "vars",
  "classes",
  "style",
  "shape",
  "label",
  "icon",
  "tooltip",
  "link",
  "near",
  "width",
  "height",
  "grid-rows",
  "grid-columns",
  "grid-gap",
  "source-arrowhead",
  "target-arrowhead",
  "layers",
  "scenarios",
  "steps",
]);

function createSafeIdMapper(prefix: string, reserved: Set<string> = new Set()): (rawId: string) => string {
  const assigned = new Map<string, string>();
  const used = new Set<string>();

  return (rawId: string): string => {
    const existing = assigned.get(rawId);
    if (existing !== undefined) return existing;

    let base = rawId.replace(/[^A-Za-z0-9_]/g, "_").replace(/^_+|_+$/g, "");
    if (!base || /^[0-9]/.test(base) || reserved.has(base.toLowerCase())) {
      base = `${prefix}_${base || "node"}`;
    }

    let candidate = base;
    let counter = 2;
    while (used.has(candidate) || reserved.has(candidate.toLowerCase())) {
      candidate = `${base}_${counter}`;
      counter += 1;
    }

    assigned.set(rawId, candidate);
    used.add(candidate);
    return candidate;
  };
}

function firstNonEmptyString(...values: unknown[]): string | undefined {
  for (const val of values) {
    if (typeof val === "string") {
      const trimmed = val.trim();
      if (trimmed.length > 0) return trimmed;
    }
  }
  return undefined;
}

function extractRuleName(node: PolyglotDiagramNode): string {
  const fromData = typeof node.data?.["ruleName"] === "string" ? node.data["ruleName"] : undefined;
  return firstNonEmptyString(node.properties?.ruleName, fromData, node.properties?.className) ?? "";
}

function extractCompartments(node: PolyglotDiagramNode): NormalizedCompartment[] {
  const rawSections =
    node.compartments ??
    (Array.isArray(node.data?.["sections"]) ? (node.data["sections"] as { header: string; entries: string[] }[]) : []);
  const result: NormalizedCompartment[] = [];
  for (const sec of rawSections) {
    if (!sec || !Array.isArray(sec.entries)) continue;
    const entries = sec.entries.map((e) => (typeof e === "string" ? e.trim() : "")).filter((e) => e.length > 0);
    if (entries.length > 0) {
      result.push({
        header: typeof sec.header === "string" ? sec.header.trim() : "",
        entries,
      });
    }
  }
  return result;
}

function extractPorts(node: PolyglotDiagramNode): NormalizedPort[] {
  const items = node.ports?.items ?? [];
  const ports: NormalizedPort[] = [];
  for (const item of items) {
    const labelText =
      firstNonEmptyString(
        item.label?.attrs?.["text"]?.["text"],
        item.attrs?.["label"]?.["text"],
        item.attrs?.["text"]?.["text"],
        item.id,
      ) ?? "";
    if (!labelText) continue;
    ports.push({
      name: labelText,
      direction: typeof item.direction === "string" ? item.direction : undefined,
      type: typeof item.connectorType === "string" ? item.connectorType : undefined,
      isConjugated: typeof item.isConjugated === "boolean" ? item.isConjugated : undefined,
    });
  }
  return ports;
}

function inferEdgeKind(edge: PolyglotDiagramEdge): EdgeKind {
  const id = edge.id;
  if (id.startsWith("specialization_")) return "specialization";
  if (id.startsWith("composition_")) return "composition";
  if (id.startsWith("association_")) return "association";
  if (id.startsWith("typing_")) return "typing";
  if (id.startsWith("subsets_")) return "subsets";
  if (id.startsWith("redefines_")) return "redefines";
  if (id.startsWith("SatisfyRequirementUsage_")) return "satisfy";
  if (id.startsWith("VerifyRequirementUsage_") || id.startsWith("RequirementVerificationUsage_")) {
    return "verify";
  }
  if (id.startsWith("TransitionUsage_") || id.startsWith("e_initial_") || id.startsWith("e_final_")) {
    return "transition";
  }

  const line = edge.attrs?.["line"];
  const targetMarker = line?.["targetMarker"] as Record<string, unknown> | undefined;
  const sourceMarker = line?.["sourceMarker"] as Record<string, unknown> | undefined;
  if (sourceMarker?.["name"] === "diamond") return "composition";
  if (targetMarker?.["name"] === "path" && targetMarker?.["fill"] === "#ffffff") {
    return "specialization";
  }
  if (
    (id.startsWith("ConnectionUsage_") || id.startsWith("BindingConnectorAsUsage_")) &&
    line?.["strokeDasharray"] !== undefined
  ) {
    return "delegation";
  }
  return "connection";
}

function defaultStereotypeLabel(kind: EdgeKind): string {
  switch (kind) {
    case "typing":
      return "«typed by»";
    case "subsets":
      return "«subsets»";
    case "redefines":
      return "«redefines»";
    case "satisfy":
      return "«satisfy»";
    case "verify":
      return "«verify»";
    default:
      return "";
  }
}

function buildEdgeLabel(edge: PolyglotDiagramEdge, kind: EdgeKind, sourcePort?: string, targetPort?: string): string {
  const labelParts: string[] = [];
  for (const lbl of edge.labels ?? []) {
    const text = firstNonEmptyString(lbl.attrs?.["text"]?.["text"]);
    if (text) labelParts.push(text);
  }
  let base = labelParts.join(" ").trim();
  if (!base) {
    base = defaultStereotypeLabel(kind);
  }

  if (sourcePort || targetPort) {
    const portSuffix = sourcePort && targetPort ? `${sourcePort} -> ${targetPort}` : (sourcePort ?? targetPort ?? "");
    if (portSuffix) {
      if (!base) return portSuffix;
      if (!base.includes(portSuffix)) {
        return `${base} [${portSuffix}]`;
      }
    }
  }
  return base;
}

function wouldCreateCycle(
  nodeId: string,
  candidateParentId: string,
  parentMap: Map<string, string | undefined>,
): boolean {
  let curr: string | undefined = candidateParentId;
  const visited = new Set<string>([nodeId]);
  while (curr !== undefined) {
    if (visited.has(curr)) return true;
    visited.add(curr);
    curr = parentMap.get(curr);
  }
  return false;
}

function normalizeDiagram(diagram: PolyglotDiagramData): NormalizedDiagram {
  const rawNodes = diagram.nodes ?? [];
  const rawEdges = diagram.edges ?? [];

  const rawNodeIds = new Set(rawNodes.map((n) => n.id));
  const parentMap = new Map<string, string | undefined>();
  for (const node of rawNodes) {
    if (node.parent && node.parent !== node.id && rawNodeIds.has(node.parent)) {
      parentMap.set(node.id, node.parent);
    }
  }
  for (const node of rawNodes) {
    for (const childId of node.children ?? []) {
      if (childId !== node.id && rawNodeIds.has(childId) && !parentMap.has(childId)) {
        parentMap.set(childId, node.id);
      }
    }
  }

  // Validate against cycles deterministically
  const validatedParentMap = new Map<string, string | undefined>();
  for (const node of rawNodes) {
    const cand = parentMap.get(node.id);
    if (cand && !wouldCreateCycle(node.id, cand, validatedParentMap)) {
      validatedParentMap.set(node.id, cand);
    }
  }

  const childrenMap = new Map<string, string[]>();
  const rootIds: string[] = [];
  for (const node of rawNodes) {
    const parentId = validatedParentMap.get(node.id);
    if (parentId) {
      const list = childrenMap.get(parentId) ?? [];
      list.push(node.id);
      childrenMap.set(parentId, list);
    } else {
      rootIds.push(node.id);
    }
  }

  const nodes: NormalizedNode[] = [];
  const nodeById = new Map<string, NormalizedNode>();

  for (const node of rawNodes) {
    const ruleName = extractRuleName(node);
    const label =
      firstNonEmptyString(
        node.attrs?.["tabLabel"]?.["text"],
        node.attrs?.["label"]?.["text"],
        node.data?.["label"],
        node.properties?.name,
        node.data?.["name"],
        node.id,
      ) ?? node.id;

    const stereotype = firstNonEmptyString(node.attrs?.["stereotype"]?.["text"], node.attrs?.["header"]?.["text"]);

    const normalized: NormalizedNode = {
      id: node.id,
      parentId: validatedParentMap.get(node.id),
      childIds: childrenMap.get(node.id) ?? [],
      ruleName,
      label,
      stereotype,
      compartments: extractCompartments(node),
      ports: extractPorts(node),
      isInitialPseudo: node.id === "__pseudo_initial__",
      isFinalPseudo: node.id === "__pseudo_final__",
      isSolderDot: Boolean(node.data?.["isSolderDot"]) || node.id.startsWith("__solder_"),
      isPackage: ruleName === "Package" || ruleName === "LibraryPackage",
      isState: ruleName.startsWith("State") || ruleName === "ExhibitStateUsage",
      isActor: ruleName === "ActorUsage" || ruleName === "ActorDefinition",
      isUseCase: ruleName === "UseCaseDefinition" || ruleName === "UseCaseUsage" || node.shape === "ellipse",
      isDecision: ruleName === "DecisionNode" || ruleName === "MergeNode",
      isForkJoin: ruleName === "ForkNode" || ruleName === "JoinNode",
    };
    nodes.push(normalized);
    nodeById.set(normalized.id, normalized);
  }

  const edges: NormalizedEdge[] = [];
  for (const edge of rawEdges) {
    const sourceId = typeof edge.source === "string" ? edge.source : edge.source.cell;
    const sourcePort = typeof edge.source === "object" ? edge.source.port : undefined;
    const targetId = typeof edge.target === "string" ? edge.target : edge.target.cell;
    const targetPort = typeof edge.target === "object" ? edge.target.port : undefined;

    if (!nodeById.has(sourceId) || !nodeById.has(targetId)) continue;

    const kind = inferEdgeKind(edge);
    const label = buildEdgeLabel(edge, kind, sourcePort, targetPort);

    edges.push({
      id: edge.id,
      sourceId,
      sourcePort,
      targetId,
      targetPort,
      label,
      kind,
    });
  }

  return {
    diagramType: (diagram.diagramType ?? "All").trim() || "All",
    nodes,
    nodeById,
    rootIds,
    edges,
  };
}

function collapseWhitespace(text: string): string {
  return text
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
}

function sanitizeMermaidText(text: string): string {
  return collapseWhitespace(text).replace(/"/g, "'").replace(/\|/g, "/");
}

function sanitizeMermaidClassMember(entry: string): string {
  const clean = collapseWhitespace(entry).replace(/\{/g, "(").replace(/\}/g, ")").replace(/"/g, "'");
  return clean.startsWith("+") || clean.startsWith("-") || clean.startsWith("#") ? clean : `+${clean}`;
}

function formatStereotypeInner(stereotype: string | undefined, ruleName: string): string | undefined {
  if (stereotype) {
    const inner = stereotype.replace(/[«»<>]/g, "").trim();
    if (inner) return inner;
  }
  if (!ruleName) return undefined;
  const derived = ruleName
    .replace(/Definition$/, " def")
    .replace(/Usage$/, "")
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .trim()
    .toLowerCase();
  return derived || undefined;
}

function renderMermaidClassDiagram(norm: NormalizedDiagram): string {
  const lines: string[] = ["classDiagram"];
  const mapId = createSafeIdMapper("c", MERMAID_RESERVED_IDS);

  // Track which Package nodes are referenced by any edge so we never turn an edge endpoint into a namespace.
  const edgeReferencedIds = new Set<string>();
  for (const edge of norm.edges) {
    edgeReferencedIds.add(edge.sourceId);
    edgeReferencedIds.add(edge.targetId);
  }

  const emitClassNode = (node: NormalizedNode, indent: string): void => {
    const cid = mapId(node.id);
    const label = sanitizeMermaidText(node.label);
    const stereo = formatStereotypeInner(node.stereotype, node.ruleName);
    const memberLines: string[] = [];

    if (stereo) {
      memberLines.push(`<<${sanitizeMermaidText(stereo)}>>`);
    }
    for (const comp of node.compartments) {
      for (const entry of comp.entries) {
        memberLines.push(sanitizeMermaidClassMember(entry));
      }
    }
    const existingText = memberLines.join("\n");
    for (const port of node.ports) {
      const portStr = port.type ? `${port.name} : ${port.type}` : port.name;
      if (!existingText.includes(port.name)) {
        const dirPrefix = port.direction ? `${port.direction} ` : "";
        memberLines.push(sanitizeMermaidClassMember(`${dirPrefix}port ${portStr}`));
      }
    }

    if (memberLines.length === 0) {
      lines.push(`${indent}class ${cid}["${label}"]`);
    } else {
      lines.push(`${indent}class ${cid}["${label}"] {`);
      for (const m of memberLines) {
        lines.push(`${indent}  ${m}`);
      }
      lines.push(`${indent}}`);
    }
  };

  // Mermaid classDiagram supports single-level namespaces. Flatten nested packages inside top-level namespaces.
  const collectNamespaceDescendants = (pkgId: string, out: NormalizedNode[]): void => {
    const pkg = norm.nodeById.get(pkgId);
    if (!pkg) return;
    for (const childId of pkg.childIds) {
      const child = norm.nodeById.get(childId);
      if (!child) continue;
      if (child.isPackage && child.childIds.length > 0 && !edgeReferencedIds.has(child.id)) {
        collectNamespaceDescendants(child.id, out);
      } else {
        out.push(child);
        if (child.childIds.length > 0) {
          collectNamespaceDescendants(child.id, out);
        }
      }
    }
  };

  const emitted = new Set<string>();
  const emitSubtree = (nodeId: string, indent: string): void => {
    if (emitted.has(nodeId)) return;
    const node = norm.nodeById.get(nodeId);
    if (!node) return;

    if (node.isPackage && node.childIds.length > 0 && !edgeReferencedIds.has(node.id)) {
      const descendants: NormalizedNode[] = [];
      collectNamespaceDescendants(node.id, descendants);
      if (descendants.length > 0) {
        const nsId = mapId(node.id);
        lines.push(`${indent}namespace ${nsId} {`);
        for (const desc of descendants) {
          if (!emitted.has(desc.id)) {
            emitted.add(desc.id);
            emitClassNode(desc, `${indent}  `);
          }
        }
        lines.push(`${indent}}`);
        emitted.add(node.id);
        return;
      }
    }

    emitted.add(node.id);
    emitClassNode(node, indent);
    for (const childId of node.childIds) {
      emitSubtree(childId, indent);
    }
  };

  for (const rootId of norm.rootIds) {
    emitSubtree(rootId, "  ");
  }

  for (const edge of norm.edges) {
    const src = mapId(edge.sourceId);
    const tgt = mapId(edge.targetId);
    const lbl = sanitizeMermaidText(edge.label);
    let arrow = "-->";
    switch (edge.kind) {
      case "specialization":
        arrow = "--|>";
        break;
      case "composition":
        arrow = "*--";
        break;
      case "association":
        arrow = "--";
        break;
      case "typing":
      case "subsets":
      case "redefines":
      case "satisfy":
      case "verify":
      case "delegation":
        arrow = "..>";
        break;
      default:
        arrow = "-->";
        break;
    }
    lines.push(lbl ? `  ${src} ${arrow} ${tgt} : ${lbl}` : `  ${src} ${arrow} ${tgt}`);
  }

  return lines.join("\n") + "\n";
}

function getAncestors(nodeId: string, nodeById: Map<string, NormalizedNode>): string[] {
  const chain: string[] = [];
  let curr = nodeById.get(nodeId)?.parentId;
  while (curr !== undefined) {
    chain.unshift(curr);
    curr = nodeById.get(curr)?.parentId;
  }
  return chain;
}

function lowestCommonContainer(
  srcId: string,
  tgtId: string,
  nodeById: Map<string, NormalizedNode>,
  containerIds: Set<string>,
): string | undefined {
  const srcAnc = getAncestors(srcId, nodeById);
  const tgtAnc = getAncestors(tgtId, nodeById);
  let lca: string | undefined;
  const len = Math.min(srcAnc.length, tgtAnc.length);
  for (let i = 0; i < len; i++) {
    if (srcAnc[i] === tgtAnc[i] && containerIds.has(srcAnc[i]!)) {
      lca = srcAnc[i];
    } else if (srcAnc[i] !== tgtAnc[i]) {
      break;
    }
  }
  return lca;
}

function renderMermaidStateDiagram(norm: NormalizedDiagram): string {
  const lines: string[] = ["stateDiagram-v2"];
  const mapId = createSafeIdMapper("s", MERMAID_RESERVED_IDS);

  const stateIdFor = (node: NormalizedNode): string =>
    node.isInitialPseudo || node.isFinalPseudo ? "[*]" : mapId(node.id);

  const containerIds = new Set<string>();
  for (const node of norm.nodes) {
    if (!node.isInitialPseudo && !node.isFinalPseudo && node.childIds.length > 0) {
      containerIds.add(node.id);
    }
  }

  const edgesByContainer = new Map<string | undefined, NormalizedEdge[]>();
  for (const edge of norm.edges) {
    const lca = lowestCommonContainer(edge.sourceId, edge.targetId, norm.nodeById, containerIds);
    const list = edgesByContainer.get(lca) ?? [];
    list.push(edge);
    edgesByContainer.set(lca, list);
  }

  const emitEdge = (edge: NormalizedEdge, indent: string): void => {
    const srcNode = norm.nodeById.get(edge.sourceId);
    const tgtNode = norm.nodeById.get(edge.targetId);
    if (!srcNode || !tgtNode) return;
    const src = stateIdFor(srcNode);
    const tgt = stateIdFor(tgtNode);
    const lbl = sanitizeMermaidText(edge.label);
    lines.push(lbl ? `${indent}${src} --> ${tgt} : ${lbl}` : `${indent}${src} --> ${tgt}`);
  };

  const emitStateNode = (nodeId: string, indent: string): void => {
    const node = norm.nodeById.get(nodeId);
    if (!node || node.isInitialPseudo || node.isFinalPseudo) return;
    const sid = mapId(node.id);
    const label = sanitizeMermaidText(node.label);

    if (node.childIds.length > 0) {
      lines.push(`${indent}state "${label}" as ${sid} {`);
      for (const childId of node.childIds) {
        emitStateNode(childId, `${indent}  `);
      }
      for (const edge of edgesByContainer.get(node.id) ?? []) {
        emitEdge(edge, `${indent}  `);
      }
      lines.push(`${indent}}`);
    } else {
      lines.push(`${indent}state "${label}" as ${sid}`);
      for (const comp of node.compartments) {
        for (const entry of comp.entries) {
          lines.push(`${indent}${sid} : ${sanitizeMermaidText(entry)}`);
        }
      }
    }
  };

  for (const rootId of norm.rootIds) {
    emitStateNode(rootId, "  ");
  }
  for (const edge of edgesByContainer.get(undefined) ?? []) {
    emitEdge(edge, "  ");
  }

  return lines.join("\n") + "\n";
}

function formatNodeMultilineLabel(node: NormalizedNode, lineBreak: string): string {
  const parts: string[] = [];
  const stereo = formatStereotypeInner(node.stereotype, node.ruleName);
  if (stereo) {
    parts.push(`«${stereo}»`);
  }
  parts.push(node.label);

  for (const comp of node.compartments) {
    if (comp.entries.length > 0) {
      if (comp.header) {
        parts.push(`[${comp.header}]`);
      }
      for (const entry of comp.entries) {
        parts.push(entry);
      }
    }
  }
  const existing = parts.join("\n");
  const extraPorts = node.ports.filter((p) => !existing.includes(p.name));
  if (extraPorts.length > 0) {
    parts.push("[ports]");
    for (const port of extraPorts) {
      parts.push(port.type ? `${port.name} : ${port.type}` : port.name);
    }
  }
  return parts.join(lineBreak);
}

function renderMermaidFlowchart(norm: NormalizedDiagram): string {
  const lines: string[] = ["flowchart LR"];
  const mapId = createSafeIdMapper("n", MERMAID_RESERVED_IDS);

  const emitNode = (nodeId: string, indent: string): void => {
    const node = norm.nodeById.get(nodeId);
    if (!node) return;
    const mid = mapId(node.id);

    if (node.isInitialPseudo) {
      lines.push(`${indent}${mid}(("●"))`);
      return;
    }
    if (node.isFinalPseudo) {
      lines.push(`${indent}${mid}((("◎")))`);
      return;
    }
    if (node.isSolderDot) {
      lines.push(`${indent}${mid}((" "))`);
      return;
    }

    if (node.childIds.length > 0 || node.isPackage) {
      const containerLabel = sanitizeMermaidText(node.stereotype ? `${node.stereotype} ${node.label}` : node.label);
      lines.push(`${indent}subgraph ${mid}["${containerLabel}"]`);
      if (node.childIds.length === 0) {
        // Empty package placeholder not needed; Mermaid allows empty subgraphs, or a dummy comment
      } else {
        for (const childId of node.childIds) {
          emitNode(childId, `${indent}  `);
        }
      }
      lines.push(`${indent}end`);
      return;
    }

    const textParts: string[] = [];
    const stereo = formatStereotypeInner(node.stereotype, node.ruleName);
    if (stereo) {
      textParts.push(sanitizeMermaidText(`«${stereo}»`));
    }
    textParts.push(sanitizeMermaidText(node.label));
    for (const comp of node.compartments) {
      for (const entry of comp.entries) {
        textParts.push(sanitizeMermaidText(entry));
      }
    }
    const labelHtml = textParts.join("<br/>");

    if (node.isDecision) {
      lines.push(`${indent}${mid}{"${labelHtml}"}`);
    } else if (node.isUseCase || node.isActor) {
      lines.push(`${indent}${mid}(["${labelHtml}"])`);
    } else {
      lines.push(`${indent}${mid}["${labelHtml}"]`);
    }
  };

  for (const rootId of norm.rootIds) {
    emitNode(rootId, "  ");
  }

  for (const edge of norm.edges) {
    const src = mapId(edge.sourceId);
    const tgt = mapId(edge.targetId);
    const lbl = sanitizeMermaidText(edge.label);
    const isDashed =
      edge.kind === "delegation" ||
      edge.kind === "typing" ||
      edge.kind === "subsets" ||
      edge.kind === "redefines" ||
      edge.kind === "satisfy" ||
      edge.kind === "verify";

    if (edge.kind === "association") {
      lines.push(lbl ? `  ${src} ---|"${lbl}"| ${tgt}` : `  ${src} --- ${tgt}`);
    } else if (isDashed) {
      lines.push(lbl ? `  ${src} -.->|"${lbl}"| ${tgt}` : `  ${src} -.-> ${tgt}`);
    } else {
      lines.push(lbl ? `  ${src} -->|"${lbl}"| ${tgt}` : `  ${src} --> ${tgt}`);
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * Exports a `PolyglotDiagramData` graph to Mermaid syntax.
 *
 * Selects `classDiagram` for `BDD`/`Requirement`/`Package`,
 * `stateDiagram-v2` for `StateMachine`, and `flowchart LR` for
 * `IBD`/`Activity`/`All` and other views.
 */
export function toMermaid(diagram: PolyglotDiagramData, view?: string): string {
  const norm = normalizeDiagram(diagram);
  const effectiveView = (view ?? norm.diagramType).trim().toLowerCase();

  if (effectiveView === "statemachine") {
    return renderMermaidStateDiagram(norm);
  }
  if (effectiveView === "bdd" || effectiveView === "requirement" || effectiveView === "package") {
    return renderMermaidClassDiagram(norm);
  }
  return renderMermaidFlowchart(norm);
}

function escapeDotString(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n");
}

function escapeDotRecordField(text: string): string {
  return collapseWhitespace(text)
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\{/g, "\\{")
    .replace(/\}/g, "\\}")
    .replace(/\|/g, "\\|")
    .replace(/</g, "\\<")
    .replace(/>/g, "\\>");
}

/**
 * Exports a `PolyglotDiagramData` graph to Graphviz DOT (`digraph`) syntax
 * with `subgraph cluster_*` containers, node labels, and edge labels.
 */
export function toGraphvizDot(diagram: PolyglotDiagramData): string {
  const norm = normalizeDiagram(diagram);
  const mapNodeId = createSafeIdMapper("n", DOT_RESERVED_IDS);
  const mapClusterId = createSafeIdMapper("cluster", DOT_RESERVED_IDS);

  const isClusterNode = (node: NormalizedNode): boolean => node.childIds.length > 0 || node.isPackage;

  // Identify container nodes that are directly targeted or sourced by edges so we can create anchor nodes inside their clusters.
  const clusterAnchorTargets = new Set<string>();
  for (const edge of norm.edges) {
    const srcNode = norm.nodeById.get(edge.sourceId);
    const tgtNode = norm.nodeById.get(edge.targetId);
    if (srcNode && isClusterNode(srcNode)) clusterAnchorTargets.add(srcNode.id);
    if (tgtNode && isClusterNode(tgtNode)) clusterAnchorTargets.add(tgtNode.id);
  }

  const lines: string[] = [
    "digraph SysML2Diagram {",
    "  rankdir=LR;",
    "  compound=true;",
    '  node [shape=record, fontname="Helvetica", fontsize=11];',
    '  edge [fontname="Helvetica", fontsize=10];',
  ];

  const clusterNameOf = (nodeId: string): string => {
    const raw = mapClusterId(nodeId);
    return raw.startsWith("cluster_") ? raw : `cluster_${raw}`;
  };

  const emitDotNode = (nodeId: string, indent: string): void => {
    const node = norm.nodeById.get(nodeId);
    if (!node) return;

    if (isClusterNode(node)) {
      const cName = clusterNameOf(node.id);
      const header = node.stereotype ? `${node.stereotype}\n${node.label}` : node.label;
      lines.push(`${indent}subgraph ${cName} {`);
      lines.push(`${indent}  label="${escapeDotString(header)}";`);
      lines.push(`${indent}  style=rounded;`);
      if (clusterAnchorTargets.has(node.id) || node.childIds.length === 0) {
        const anchorId = mapNodeId(node.id);
        lines.push(`${indent}  ${anchorId} [shape=point, width=0.01, style=invis, label=""];`);
      }
      for (const childId of node.childIds) {
        emitDotNode(childId, `${indent}  `);
      }
      lines.push(`${indent}}`);
      return;
    }

    const nid = mapNodeId(node.id);
    if (node.isInitialPseudo) {
      lines.push(
        `${indent}${nid} [shape=circle, style=filled, fillcolor=black, label="", width=0.22, fixedsize=true];`,
      );
      return;
    }
    if (node.isFinalPseudo) {
      lines.push(
        `${indent}${nid} [shape=doublecircle, style=filled, fillcolor=black, label="", width=0.24, fixedsize=true];`,
      );
      return;
    }
    if (node.isSolderDot) {
      lines.push(`${indent}${nid} [shape=point, width=0.08, label=""];`);
      return;
    }
    if (node.isDecision) {
      lines.push(`${indent}${nid} [shape=diamond, label="${escapeDotString(node.label)}"];`);
      return;
    }
    if (node.isUseCase) {
      const lbl = node.stereotype ? `${node.stereotype}\n${node.label}` : node.label;
      lines.push(`${indent}${nid} [shape=ellipse, label="${escapeDotString(lbl)}"];`);
      return;
    }
    if (node.isActor) {
      lines.push(`${indent}${nid} [shape=box, style=dashed, label="${escapeDotString(`«actor»\n${node.label}`)}"];`);
      return;
    }

    const stereo = formatStereotypeInner(node.stereotype, node.ruleName);
    const headerPart = stereo
      ? `${escapeDotRecordField(`«${stereo}»`)}\\n${escapeDotRecordField(node.label)}`
      : escapeDotRecordField(node.label);

    if (node.compartments.length > 0 || node.ports.length > 0) {
      const recordSections: string[] = [headerPart];
      for (const comp of node.compartments) {
        const compLines = comp.entries.map((e) => `${escapeDotRecordField(e)}\\l`).join("");
        const head = comp.header ? `${escapeDotRecordField(comp.header)}\\n` : "";
        recordSections.push(`${head}${compLines}`);
      }
      if (node.ports.length > 0) {
        const portLines = node.ports
          .map((p) => {
            const pText = p.type ? `${p.name} : ${p.type}` : p.name;
            return `${escapeDotRecordField(pText)}\\l`;
          })
          .join("");
        recordSections.push(`ports\\n${portLines}`);
      }
      lines.push(`${indent}${nid} [shape=record, label="{${recordSections.join(" | ")}}"];`);
    } else {
      lines.push(
        `${indent}${nid} [shape=box, style=rounded, label="${escapeDotString(stereo ? `«${stereo}»\n${node.label}` : node.label)}"];`,
      );
    }
  };

  for (const rootId of norm.rootIds) {
    emitDotNode(rootId, "  ");
  }

  for (const edge of norm.edges) {
    const srcNode = norm.nodeById.get(edge.sourceId);
    const tgtNode = norm.nodeById.get(edge.targetId);
    if (!srcNode || !tgtNode) continue;

    const src = mapNodeId(edge.sourceId);
    const tgt = mapNodeId(edge.targetId);
    const attrs: string[] = [];

    if (edge.label) {
      attrs.push(`label="${escapeDotString(edge.label)}"`);
    }
    if (isClusterNode(srcNode)) {
      attrs.push(`ltail=${clusterNameOf(srcNode.id)}`);
    }
    if (isClusterNode(tgtNode)) {
      attrs.push(`lhead=${clusterNameOf(tgtNode.id)}`);
    }

    switch (edge.kind) {
      case "specialization":
        attrs.push("arrowhead=empty");
        break;
      case "composition":
        attrs.push("dir=both", "arrowtail=diamond", "arrowhead=none");
        break;
      case "association":
        attrs.push("style=dashed", "arrowhead=none");
        break;
      case "typing":
      case "subsets":
      case "redefines":
      case "satisfy":
      case "verify":
      case "delegation":
        attrs.push("style=dashed");
        break;
      default:
        break;
    }

    const attrStr = attrs.length > 0 ? ` [${attrs.join(", ")}]` : "";
    lines.push(`  ${src} -> ${tgt}${attrStr};`);
  }

  lines.push("}");
  return lines.join("\n") + "\n";
}

function escapePlantUmlText(text: string): string {
  return collapseWhitespace(text).replace(/"/g, "'");
}

/**
 * Exports a `PolyglotDiagramData` graph to PlantUML (`@startuml` ... `@enduml`) syntax.
 */
export function toPlantUml(diagram: PolyglotDiagramData): string {
  const norm = normalizeDiagram(diagram);
  const mapId = createSafeIdMapper("el");
  const isStateView = norm.diagramType.toLowerCase() === "statemachine";

  const plantIdFor = (node: NormalizedNode): string =>
    node.isInitialPseudo || node.isFinalPseudo ? "[*]" : mapId(node.id);

  const lines: string[] = ["@startuml"];

  const containerIds = new Set<string>();
  for (const node of norm.nodes) {
    if (!node.isInitialPseudo && !node.isFinalPseudo && node.childIds.length > 0) {
      containerIds.add(node.id);
    }
  }

  const edgesByContainer = new Map<string | undefined, NormalizedEdge[]>();
  for (const edge of norm.edges) {
    const lca = isStateView
      ? lowestCommonContainer(edge.sourceId, edge.targetId, norm.nodeById, containerIds)
      : undefined;
    const list = edgesByContainer.get(lca) ?? [];
    list.push(edge);
    edgesByContainer.set(lca, list);
  }

  const emitEdge = (edge: NormalizedEdge, indent: string): void => {
    const srcNode = norm.nodeById.get(edge.sourceId);
    const tgtNode = norm.nodeById.get(edge.targetId);
    if (!srcNode || !tgtNode) return;
    const src = plantIdFor(srcNode);
    const tgt = plantIdFor(tgtNode);

    let arrow = "-->";
    switch (edge.kind) {
      case "specialization":
        arrow = "--|>";
        break;
      case "composition":
        arrow = "*--";
        break;
      case "association":
        arrow = "--";
        break;
      case "typing":
      case "subsets":
      case "redefines":
      case "satisfy":
      case "verify":
      case "delegation":
        arrow = "..>";
        break;
      default:
        arrow = "-->";
        break;
    }
    const lbl = escapePlantUmlText(edge.label);
    lines.push(lbl ? `${indent}${src} ${arrow} ${tgt} : ${lbl}` : `${indent}${src} ${arrow} ${tgt}`);
  };

  const emitNode = (nodeId: string, indent: string): void => {
    const node = norm.nodeById.get(nodeId);
    if (!node || node.isInitialPseudo || node.isFinalPseudo) return;
    const pid = mapId(node.id);
    const label = escapePlantUmlText(node.label);
    const stereo = formatStereotypeInner(node.stereotype, node.ruleName);
    const stereoSuffix = stereo ? ` <<${escapePlantUmlText(stereo)}>>` : "";

    if (node.isPackage) {
      if (node.childIds.length > 0) {
        lines.push(`${indent}package "${label}" as ${pid} {`);
        for (const childId of node.childIds) {
          emitNode(childId, `${indent}  `);
        }
        if (isStateView) {
          for (const edge of edgesByContainer.get(node.id) ?? []) {
            emitEdge(edge, `${indent}  `);
          }
        }
        lines.push(`${indent}}`);
      } else {
        lines.push(`${indent}package "${label}" as ${pid}`);
      }
      return;
    }

    if (node.isState || isStateView) {
      if (node.childIds.length > 0) {
        lines.push(`${indent}state "${label}" as ${pid} {`);
        for (const childId of node.childIds) {
          emitNode(childId, `${indent}  `);
        }
        if (isStateView) {
          for (const edge of edgesByContainer.get(node.id) ?? []) {
            emitEdge(edge, `${indent}  `);
          }
        }
        lines.push(`${indent}}`);
      } else {
        lines.push(`${indent}state "${label}" as ${pid}`);
        for (const comp of node.compartments) {
          for (const entry of comp.entries) {
            lines.push(`${indent}${pid} : ${escapePlantUmlText(entry)}`);
          }
        }
      }
      return;
    }

    if (node.isActor) {
      lines.push(`${indent}actor "${label}" as ${pid}`);
      return;
    }
    if (node.isUseCase) {
      lines.push(`${indent}usecase "${label}" as ${pid}`);
      return;
    }

    if (node.childIds.length > 0) {
      lines.push(`${indent}rectangle "${label}" as ${pid}${stereoSuffix} {`);
      for (const childId of node.childIds) {
        emitNode(childId, `${indent}  `);
      }
      lines.push(`${indent}}`);
      return;
    }

    if (node.compartments.length > 0 || node.ports.length > 0) {
      lines.push(`${indent}class "${label}" as ${pid}${stereoSuffix} {`);
      for (const comp of node.compartments) {
        if (comp.header) {
          lines.push(`${indent}  -- ${escapePlantUmlText(comp.header)} --`);
        }
        for (const entry of comp.entries) {
          lines.push(`${indent}  ${escapePlantUmlText(entry)}`);
        }
      }
      if (node.ports.length > 0) {
        lines.push(`${indent}  -- ports --`);
        for (const port of node.ports) {
          const portStr = port.type ? `${port.name} : ${port.type}` : port.name;
          lines.push(`${indent}  ${escapePlantUmlText(portStr)}`);
        }
      }
      lines.push(`${indent}}`);
    } else {
      lines.push(`${indent}class "${label}" as ${pid}${stereoSuffix}`);
    }
  };

  for (const rootId of norm.rootIds) {
    emitNode(rootId, "");
  }

  for (const edge of edgesByContainer.get(undefined) ?? []) {
    emitEdge(edge, "");
  }

  lines.push("@enduml");
  return lines.join("\n") + "\n";
}

function escapeD2String(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n");
}

/**
 * Exports a `PolyglotDiagramData` graph to D2 syntax with nested containers/blocks
 * and directed connections.
 */
export function toD2(diagram: PolyglotDiagramData): string {
  const norm = normalizeDiagram(diagram);
  const mapLocalId = createSafeIdMapper("d", D2_RESERVED_IDS);
  const d2PathById = new Map<string, string>();
  const lines: string[] = ["direction: right"];

  const emitD2Node = (nodeId: string, parentPath: string | undefined, indent: string): void => {
    const node = norm.nodeById.get(nodeId);
    if (!node) return;
    const localId = mapLocalId(node.id);
    const fullPath = parentPath ? `${parentPath}.${localId}` : localId;
    d2PathById.set(node.id, fullPath);

    if (node.isInitialPseudo) {
      lines.push(`${indent}${localId}: "" {`);
      lines.push(`${indent}  shape: circle`);
      lines.push(`${indent}  style.fill: "#111827"`);
      lines.push(`${indent}  width: 20`);
      lines.push(`${indent}  height: 20`);
      lines.push(`${indent}}`);
      return;
    }
    if (node.isFinalPseudo) {
      lines.push(`${indent}${localId}: "" {`);
      lines.push(`${indent}  shape: circle`);
      lines.push(`${indent}  style.fill: "#111827"`);
      lines.push(`${indent}  style.double-border: true`);
      lines.push(`${indent}  width: 24`);
      lines.push(`${indent}  height: 24`);
      lines.push(`${indent}}`);
      return;
    }
    if (node.isSolderDot) {
      lines.push(`${indent}${localId}: "" {`);
      lines.push(`${indent}  shape: circle`);
      lines.push(`${indent}  width: 8`);
      lines.push(`${indent}  height: 8`);
      lines.push(`${indent}}`);
      return;
    }

    if (node.childIds.length > 0) {
      const containerLabel = node.stereotype ? `${node.stereotype}\n${node.label}` : node.label;
      lines.push(`${indent}${localId}: "${escapeD2String(containerLabel)}" {`);
      if (node.isPackage) {
        lines.push(`${indent}  shape: package`);
      }
      for (const childId of node.childIds) {
        emitD2Node(childId, fullPath, `${indent}  `);
      }
      lines.push(`${indent}}`);
      return;
    }

    const labelText = formatNodeMultilineLabel(node, "\n");
    const shape = node.isPackage
      ? "package"
      : node.isActor
        ? "person"
        : node.isUseCase
          ? "oval"
          : node.isDecision
            ? "diamond"
            : "rectangle";

    lines.push(`${indent}${localId}: "${escapeD2String(labelText)}" {`);
    lines.push(`${indent}  shape: ${shape}`);
    lines.push(`${indent}}`);
  };

  for (const rootId of norm.rootIds) {
    emitD2Node(rootId, undefined, "");
  }

  for (const edge of norm.edges) {
    const srcPath = d2PathById.get(edge.sourceId);
    const tgtPath = d2PathById.get(edge.targetId);
    if (!srcPath || !tgtPath) continue;

    const lbl = collapseWhitespace(edge.label);
    const arrow = edge.kind === "association" ? "--" : "->";
    const isDashed =
      edge.kind === "delegation" ||
      edge.kind === "typing" ||
      edge.kind === "subsets" ||
      edge.kind === "redefines" ||
      edge.kind === "satisfy" ||
      edge.kind === "verify" ||
      edge.kind === "association";

    const connHeader = lbl
      ? `${srcPath} ${arrow} ${tgtPath}: "${escapeD2String(lbl)}"`
      : `${srcPath} ${arrow} ${tgtPath}`;

    if (isDashed) {
      lines.push(`${connHeader} {`);
      lines.push("  style.stroke-dash: 4");
      lines.push("}");
    } else if (edge.kind === "specialization") {
      lines.push(`${connHeader} {`);
      lines.push("  target-arrowhead.shape: triangle");
      lines.push("  target-arrowhead.style.filled: false");
      lines.push("}");
    } else {
      lines.push(connHeader);
    }
  }

  return lines.join("\n") + "\n";
}

/**
 * Renders a `PolyglotDiagramData` graph in the requested text diagram format.
 */
export function renderSysML2DiagramText(
  diagram: PolyglotDiagramData,
  format: SysML2TextDiagramFormat,
  view?: string,
): string {
  switch (format) {
    case "mermaid":
      return toMermaid(diagram, view);
    case "dot":
      return toGraphvizDot(diagram);
    case "plantuml":
      return toPlantUml(diagram);
    case "d2":
      return toD2(diagram);
    default: {
      const exhaustive: never = format;
      throw new Error(`Unsupported SysML2 text diagram format: ${String(exhaustive)}`);
    }
  }
}
