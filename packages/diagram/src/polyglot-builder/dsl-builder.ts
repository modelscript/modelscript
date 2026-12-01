// SPDX-License-Identifier: AGPL-3.0-or-later

import { extractDeclarationFromText } from "./resolution.js";
import type {
  DSLDiagramConfig,
  PolyglotDiagramData,
  PolyglotDiagramEdge,
  PolyglotDiagramNode,
  RawDSLEdge,
  RawDSLNode,
  X6PortGroup,
  X6PortItem,
} from "./types.js";

const DSL_EQUATION_KEYWORDS = new Set([
  "if",
  "then",
  "else",
  "elseif",
  "time",
  "der",
  "true",
  "false",
  "and",
  "or",
  "not",
  "initial",
  "terminal",
  "sample",
  "pre",
  "edge",
  "change",
  "reinit",
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "atan2",
  "sinh",
  "cosh",
  "tanh",
  "exp",
  "log",
  "log10",
  "sqrt",
  "abs",
  "min",
  "max",
  "mod",
  "rem",
  "floor",
  "ceil",
  "sign",
  "div",
  "noEvent",
  "smooth",
  "cardinality",
  "homotopy",
  "semiLinear",
  "in",
  "out",
  "connect",
]);

/**
 * Adapts raw AST diagram records and DSL DiagramConfig into full X6-compatible PolyglotDiagramData.
 */
export function buildDiagramFromDSL(
  data: { nodes: RawDSLNode[]; edges: RawDSLEdge[] },
  diagramConfig?: DSLDiagramConfig,
  syntaxNames?: Record<number, string> | string[],
  activeView?: string,
  sourceText?: string,
): PolyglotDiagramData {
  const nodes: PolyglotDiagramNode[] = [];
  const edges: PolyglotDiagramEdge[] = [];

  const rawNodes = data.nodes || [];
  const rawEdges = data.edges || [];

  const getNodeText = (rawNode: RawDSLNode): string => {
    if (rawNode.text) return rawNode.text;
    if (
      sourceText &&
      typeof rawNode.startOffset === "number" &&
      typeof rawNode.endOffset === "number" &&
      rawNode.endOffset > rawNode.startOffset &&
      rawNode.endOffset <= sourceText.length
    ) {
      return sourceText.slice(rawNode.startOffset, rawNode.endOffset);
    }
    return "";
  };

  const configuredNodeRules = new Set(Object.keys(diagramConfig?.entities || {}));
  const configuredEdgeRules = new Set(Object.keys(diagramConfig?.connections || {}));

  // Identify container rules (subsystem, group)
  const containerRules = new Set<string>();
  for (const [rName, nCfg] of Object.entries(diagramConfig?.entities || {})) {
    if (nCfg?.shape === "subsystem" || nCfg?.role === "group") {
      containerRules.add(rName);
    }
  }

  // 1. Separate containers and component nodes
  const containerNodes: { rawNode: RawDSLNode; ruleName: string }[] = [];
  const componentNodes: { rawNode: RawDSLNode; ruleName: string }[] = [];
  const componentNameToNodeId = new Map<string, string>();

  const lookupRuleName = (typeId: number | undefined, fallback: string): string => {
    if (typeId !== undefined && syntaxNames) {
      const found = syntaxNames[typeId];
      if (found) return found;
    }
    return fallback;
  };

  for (const rawNode of rawNodes) {
    const ruleName = lookupRuleName(rawNode.typeId, "Node");

    // If nodes are explicitly configured in DSL, ignore non-configured wrapper nodes (e.g. Program)
    if (configuredNodeRules.size > 0 && !configuredNodeRules.has(ruleName)) {
      continue;
    }
    // If this rule is configured as an edge (e.g. Equation), handle it in edge pass
    if (configuredEdgeRules.has(ruleName)) {
      continue;
    }

    if (containerRules.has(ruleName)) {
      containerNodes.push({ rawNode, ruleName });
    } else {
      componentNodes.push({ rawNode, ruleName });
    }
  }

  // 2. Build Container Nodes (e.g. ModelDef)
  for (const { rawNode, ruleName } of containerNodes) {
    const nodeConfig = diagramConfig?.entities?.[ruleName];
    const style = nodeConfig?.style || {};
    let containerName = rawNode.name || rawNode.label;
    if (!containerName) {
      const text = getNodeText(rawNode);
      const match = text.match(/\b(?:model|package|block|subsystem|class)\s+([a-zA-Z_][a-zA-Z0-9_]*)/i);
      containerName = match ? match[1]! : `${ruleName} #${rawNode.nodePtr || rawNode.id.replace("node_", "")}`;
    }

    const fill = style.fill || "rgba(30, 41, 59, 0.7)";
    const stroke = style.stroke || "#38bdf8";
    const strokeWidth = style.strokeWidth || 2;
    const rx = style.rx || 8;
    const ry = style.ry || 8;

    const x6Node: PolyglotDiagramNode = {
      id: rawNode.id,
      x: rawNode.x || 0,
      y: rawNode.y || 0,
      width: rawNode.width || 340,
      height: rawNode.height || 200,
      angle: rawNode.rotation || 0,
      opacity: style.opacity !== undefined ? style.opacity : 1,
      zIndex: -1,
      shape: "rect",
      autoLayout: true,
      attrs: {
        body: { fill, stroke, strokeWidth, rx, ry },
        label: {
          text: containerName,
          fill: style.textColor || "#38bdf8",
          fontSize: 13,
          fontWeight: "bold",
          textAnchor: "start",
          textVerticalAnchor: "top",
          refX: 16,
          refY: 16,
        },
      },
      markup: [
        {
          tagName: "rect",
          selector: "body",
          attrs: { fill, stroke, strokeWidth, rx, ry },
        },
        {
          tagName: "text",
          selector: "label",
          textContent: containerName,
          attrs: {
            fill: style.textColor || "#38bdf8",
            fontSize: 13,
            fontWeight: "bold",
            textAnchor: "start",
            textVerticalAnchor: "top",
            refX: 16,
            refY: 16,
          },
        },
      ],
      properties: {
        name: containerName,
        className: ruleName,
        description: containerName,
        parameters: [],
        ruleName,
      },
      data: {
        name: containerName,
        label: containerName,
        ruleName,
      },
    };

    nodes.push(x6Node);
  }

  // 3. Build Component Nodes (e.g. Decl)
  for (const { rawNode, ruleName } of componentNodes) {
    const nodeConfig = diagramConfig?.entities?.[ruleName];
    const shape = nodeConfig?.shape || "rect";
    const stereotype =
      typeof nodeConfig?.stereotype === "string"
        ? nodeConfig.stereotype
        : ruleName
          ? `«${ruleName.toLowerCase()}»`
          : "";
    const style = nodeConfig?.style || {};
    let compType = rawNode.compType || "";
    let compName = rawNode.name || "";

    if (!compName) {
      const text = getNodeText(rawNode);
      const decl = extractDeclarationFromText(text);
      if (decl.compName) {
        compType = compType || decl.compType || "";
        compName = decl.compName;
      } else {
        compName = rawNode.label || `${ruleName} #${rawNode.nodePtr || rawNode.id.replace("node_", "")}`;
      }
    }

    componentNameToNodeId.set(compName, rawNode.id);

    let label = `${compName}${compType ? `: ${compType}` : ""}`;
    if (nodeConfig?.propertyBindings?.label && typeof nodeConfig.propertyBindings.label === "string") {
      label = nodeConfig.propertyBindings.label.replace("%name", compName).replace("%type", compType || ruleName);
    }

    // Determine parent container by byte range
    let parentId: string | undefined = undefined;
    for (const { rawNode: parentRaw } of containerNodes) {
      if (
        rawNode.startOffset !== undefined &&
        rawNode.endOffset !== undefined &&
        parentRaw.startOffset !== undefined &&
        parentRaw.endOffset !== undefined &&
        rawNode.startOffset >= parentRaw.startOffset &&
        rawNode.endOffset <= parentRaw.endOffset
      ) {
        parentId = parentRaw.id;
        break;
      }
    }

    const portItems: X6PortItem[] = [];
    if (nodeConfig?.ports) {
      const portStyle = nodeConfig.ports.style || {};
      const portFill = portStyle.fill || style.stroke || "#38bdf8";
      const portStroke = portStyle.stroke || "#ffffff";
      const portSize = portStyle.size || 8;

      portItems.push({
        id: "port_in",
        group: "left",
        attrs: {
          circle: { r: portSize / 2, magnet: true, stroke: portStroke, strokeWidth: 1.5, fill: portFill },
        },
      });
      portItems.push({
        id: "port_out",
        group: "right",
        attrs: {
          circle: { r: portSize / 2, magnet: true, stroke: portStroke, strokeWidth: 1.5, fill: portFill },
        },
      });
    }

    const portGroups: Record<string, X6PortGroup> = {
      left: {
        position: "left",
        label: { position: { name: "left", args: { y: -10 } } },
        attrs: { circle: { magnet: true } },
      },
      right: {
        position: "right",
        label: { position: { name: "right", args: { y: -10 } } },
        attrs: { circle: { magnet: true } },
      },
    };

    const fill = style.fill || "#1e293b";
    const stroke = style.stroke || "#3b82f6";
    const strokeWidth = style.strokeWidth || 2;
    const rx = style.rx || (shape === "pill" ? 18 : 6);
    const ry = style.ry || (shape === "pill" ? 18 : 6);

    const x6Node: PolyglotDiagramNode = {
      id: rawNode.id,
      parent: parentId,
      x: rawNode.x || 0,
      y: rawNode.y || 0,
      width: rawNode.width || Math.ceil(Math.max(style.width || 150, label.length * 9.5 + 40)),
      height: rawNode.height || style.height || 42,
      angle: rawNode.rotation || 0,
      opacity: style.opacity !== undefined ? style.opacity : 1,
      zIndex: 10,
      shape: "rect",
      autoLayout: true,
      attrs: {
        body: { fill, stroke, strokeWidth, rx, ry },
        ...(stereotype
          ? {
              stereotype: {
                text: stereotype,
                fill: "#94a3b8",
                fontSize: 9,
                textAnchor: "middle",
                textVerticalAnchor: "top",
                refX: 0.5,
                refY: 8,
              },
            }
          : {}),
        label: {
          text: label,
          fill: style.textColor || "#f8fafc",
          fontSize: 11,
          fontWeight: 600,
          textAnchor: "middle",
          textVerticalAnchor: "middle",
          refX: 0.5,
          refY: stereotype ? 26 : 0.5,
        },
      },
      markup: [
        {
          tagName: "rect",
          selector: "body",
          attrs: { fill, stroke, strokeWidth, rx, ry },
        },
        ...(stereotype
          ? [
              {
                tagName: "text",
                selector: "stereotype",
                textContent: stereotype,
                attrs: {
                  fill: "#94a3b8",
                  fontSize: 9,
                  textAnchor: "middle",
                  textVerticalAnchor: "top",
                  refX: 0.5,
                  refY: 8,
                },
              },
            ]
          : []),
        {
          tagName: "text",
          selector: "label",
          textContent: label,
          attrs: {
            fill: style.textColor || "#f8fafc",
            fontSize: 11,
            fontWeight: 600,
            textAnchor: "middle",
            textVerticalAnchor: "middle",
            refX: 0.5,
            refY: stereotype ? 26 : 0.5,
          },
        },
      ],
      ports: portItems.length > 0 ? { groups: portGroups, items: portItems } : undefined,
      properties: {
        name: label,
        className: ruleName,
        description: label,
        parameters: [],
        ruleName,
      },
      data: {
        name: label,
        label,
        ruleName,
      },
    };

    nodes.push(x6Node);
  }

  // 4. Build Equations as Directed Edges
  let edgeIdCounter = 0;
  for (const rawNode of rawNodes) {
    const ruleName = lookupRuleName(rawNode.typeId, "Node");
    if (!configuredEdgeRules.has(ruleName)) continue;

    const edgeConfig = diagramConfig?.connections?.[ruleName];
    const edgeStyle = edgeConfig?.style || {};
    const routerName = edgeStyle.router || "manhattan";
    const connectorName = edgeStyle.connector || "jumpover";
    const stroke = edgeStyle.stroke || "#60a5fa";
    const strokeWidth = edgeStyle.strokeWidth || 2;

    const text = getNodeText(rawNode);
    let lhsText = rawNode.lhs;
    let rhsText = rawNode.rhsText ?? "";
    let rhsIdentifiers: string[] = Array.isArray(rawNode.rhs) ? rawNode.rhs : [];

    if (!lhsText || rhsIdentifiers.length === 0) {
      const eqParts = text.split("=");
      if (eqParts.length >= 2) {
        if (!lhsText) {
          const derMatch = eqParts[0]!.match(/\bder\s*\(\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*\)/);
          if (derMatch) {
            lhsText = derMatch[1]!;
          } else {
            const lhsMatch = eqParts[0]!.match(/\b([a-zA-Z_][a-zA-Z0-9_.]*)\b/);
            lhsText = lhsMatch ? lhsMatch[1]! : eqParts[0]!.trim();
          }
        }
        if (!rhsText) {
          rhsText = eqParts.slice(1).join("=").replace(/;$/, "").trim();
        }
        if (rhsIdentifiers.length === 0) {
          const rawIds = Array.from(new Set(rhsText.match(/\b[a-zA-Z_][a-zA-Z0-9_]*\b/g) || [])) as string[];
          rhsIdentifiers = rawIds.filter((id) => !DSL_EQUATION_KEYWORDS.has(id));
        }
      }
    }

    if (lhsText) {
      const targetNodeId = componentNameToNodeId.get(lhsText);
      if (targetNodeId) {
        for (const rhsId of rhsIdentifiers) {
          const sourceNodeId = componentNameToNodeId.get(rhsId);
          if (sourceNodeId && sourceNodeId !== targetNodeId) {
            edgeIdCounter++;
            const x6Edge: PolyglotDiagramEdge = {
              id: `edge_${rawNode.id}_${sourceNodeId}_${targetNodeId}_${edgeIdCounter}`,
              shape: "edge",
              zIndex: 50,
              source: { cell: sourceNodeId, port: "port_out" },
              target: { cell: targetNodeId, port: "port_in" },
              router: { name: routerName },
              connector: { name: connectorName },
              attrs: {
                line: {
                  stroke,
                  strokeWidth,
                  targetMarker: {
                    name: "classic",
                    size: 6,
                  },
                },
              },
              labels: [
                {
                  attrs: {
                    text: {
                      text: `  ${rhsText}  `,
                      fill: "#cbd5e1",
                      fontSize: 10,
                    },
                    rect: {
                      fill: "#1e293b",
                      stroke: "#334155",
                      strokeWidth: 1,
                      rx: 3,
                      ry: 3,
                    },
                  },
                  position: 0.5,
                },
              ],
            };
            edges.push(x6Edge);
          }
        }
      }
    }
  }

  // 5. Forward any explicit edges if present
  for (const rawEdge of rawEdges) {
    const edgeRuleName = lookupRuleName(rawEdge.typeId, "Edge");
    const edgeConfig = diagramConfig?.connections?.[edgeRuleName];

    const edgeStyle = edgeConfig?.style || {};
    const routerName = edgeStyle.router || "manhattan";
    const connectorName = edgeStyle.connector || "jumpover";
    const stroke = edgeStyle.stroke || "#60a5fa";
    const strokeWidth = edgeStyle.strokeWidth || 2;

    const x6Edge: PolyglotDiagramEdge = {
      id: rawEdge.id,
      shape: "edge",
      zIndex: 50,
      source:
        typeof rawEdge.source === "string"
          ? rawEdge.source
          : rawEdge.source?.port
            ? { cell: rawEdge.source.cell, port: rawEdge.source.port }
            : (rawEdge.source?.cell ?? ""),
      target:
        typeof rawEdge.target === "string"
          ? rawEdge.target
          : rawEdge.target?.port
            ? { cell: rawEdge.target.cell, port: rawEdge.target.port }
            : (rawEdge.target?.cell ?? ""),
      router: { name: routerName },
      connector: { name: connectorName },
      attrs: {
        line: {
          stroke,
          strokeWidth,
          targetMarker: {
            name: "classic",
            size: 6,
          },
        },
      },
    };

    edges.push(x6Edge);
  }

  return {
    nodes,
    edges,
    coordinateSystem: null,
    diagramBackground: null,
    diagramType: activeView || "All",
    layout: diagramConfig?.projections?.[activeView || ""]?.defaultLayout || diagramConfig?.layout,
  };
}
