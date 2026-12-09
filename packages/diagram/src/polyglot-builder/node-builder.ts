// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildCompartmentSections } from "./compartments.js";
import {
  enrichNodePresentation,
  extractSymbolParameters,
  formatMathExpression,
  resolveParentGroupEmbedding,
  resolveTemplates,
  resolveTypeName,
} from "./resolution.js";
import type {
  GraphicsConfig,
  PolyglotDiagramNode,
  ScopeResolver,
  SymbolEntry,
  SymbolId,
  SymbolIndex,
  X6Attrs,
  X6Markup,
} from "./types.js";

export interface BuildNodesParams {
  allSymbols: SymbolEntry[];
  index: SymbolIndex;
  gfxConfig: Record<string, GraphicsConfig>;
  PORT_KINDS: Set<string>;
  STRUCTURAL_KINDS: Set<string>;
  USAGE_KINDS: Set<string>;
  STATE_BUBBLE_KINDS: Set<string>;
  CONTROL_NODE_KINDS: Set<string>;
  groupKinds: Set<string>;
  typingRules: Set<string>;
  compartmentsByParent: Map<SymbolId, SymbolEntry[]>;
  fullyAbsorbed: Set<SymbolId>;
  symbolIdToNodeId: Map<SymbolId, string>;
  resolver?: ScopeResolver | undefined;
}

export function buildPolyglotNodes(params: BuildNodesParams): {
  nodes: PolyglotDiagramNode[];
  actualNodeIds: Set<string>;
} {
  const {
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
  } = params;

  const nodes: PolyglotDiagramNode[] = [];
  const actualNodeIds = new Set<string>();

  for (const sym of allSymbols) {
    const config = gfxConfig[sym.ruleName];
    if (!config) continue;
    // Use unique symbol ID as the node ID to prevent collisions.
    const nodeId = `n_${sym.id}`;
    symbolIdToNodeId.set(sym.id, nodeId);

    if (
      config.role === "edge" ||
      config.role === "port-owner" ||
      config.role === "compartment" ||
      config.role === "port" ||
      (PORT_KINDS.has(sym.ruleName) && sym.parentId !== null)
    ) {
      continue;
    }

    // Skip symbols that were fully absorbed into a parent's compartments
    if (fullyAbsorbed.has(sym.id)) {
      continue;
    }

    const nodeConfig = config.node;
    if (!nodeConfig) continue;

    const size = nodeConfig.size ?? { width: 220, height: 50 };
    const compartmentEntries = compartmentsByParent.get(sym.id) ?? [];
    const sections = buildCompartmentSections(config, compartmentEntries, index, typingRules, resolver);

    const customCompartments = nodeConfig.compartments || config.compartments;
    const isStructural =
      (STRUCTURAL_KINDS.has(sym.ruleName) || (Array.isArray(customCompartments) && customCompartments.length > 0)) &&
      sections.length > 0;

    // Resolve name for templates
    let nameText = sym.name ?? "";
    if (USAGE_KINDS.has(sym.ruleName)) {
      const typeName = resolveTypeName(sym.id, index, resolver, typingRules);
      if (typeName) {
        nameText = `${nameText} : ${typeName}`;
      }
    }

    // Extract colors from the rule's GraphicsConfig (falls back to neutral grey)
    const configAttrs = config.node?.attrs ?? {};
    const bodyAttrs = configAttrs["body"];
    const headerAttrs = configAttrs["header"];
    const strokeColor = (bodyAttrs?.["stroke"] as string) ?? "#757575";
    const fillColor = (bodyAttrs?.["fill"] as string) ?? "#f5f5f5";
    const isDef = sym.ruleName.endsWith("Definition");
    const rawStereo =
      (headerAttrs?.["text"] as string) ??
      (isDef
        ? `\u00ab${sym.ruleName.replace("Definition", " def")}\u00bb`
        : `\u00ab${sym.ruleName.replace("Usage", "")}\u00bb`);
    const stereoKeyword = rawStereo
      .replace(/[«»]/g, "")
      .replace(/Definition$/, " def")
      .replace(/Usage$/, "")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .trim()
      .toLowerCase();
    const stereoText = `\u00ab${stereoKeyword}\u00bb`;
    const textColor = "#1e293b";
    const secHeaderColor = "#475569";
    const headerColor = strokeColor;
    const labelColor = "#0f172a";

    // ── Special case: ActorUsage/ActorDefinition → stick figure ──
    if (sym.ruleName === "ActorUsage" || sym.ruleName === "ActorDefinition") {
      const actorWidth = 60;
      const actorHeight = 80;
      const stickFigurePath =
        "M 15 0 A 5 5 0 1 1 14.99 0 Z M 15 10 L 15 25 M 5 15 L 25 15 M 15 25 L 5 40 M 15 25 L 25 40";

      const actorMarkup: X6Markup[] = [
        { tagName: "rect", selector: "body" },
        { tagName: "path", selector: "stickFigure" },
        { tagName: "text", selector: "label" },
      ];

      const actorAttrs: X6Attrs = {
        body: {
          fill: "transparent",
          stroke: "none",
          refWidth: "100%",
          refHeight: "100%",
        },
        stickFigure: {
          d: stickFigurePath,
          fill: "transparent",
          stroke: strokeColor,
          strokeWidth: 2,
          transform: "translate(15, 5)",
        },
        label: {
          text: nameText,
          fill: labelColor,
          fontSize: 13,
          fontWeight: "bold",
          textAnchor: "middle",
          textVerticalAnchor: "top",
          refX: 0.5,
          refY: 55,
        },
      };

      const node: PolyglotDiagramNode = {
        id: nodeId,
        x: 0,
        y: 0,
        width: actorWidth,
        height: actorHeight,
        angle: 0,
        opacity: 1,
        zIndex: 10,
        markup: actorMarkup,
        attrs: actorAttrs,
        shape: "rect",
        ports: { groups: {}, items: [] },
        properties: {
          name: sym.name ?? "",
          className: sym.ruleName,
          description: sym.name ?? "",
          parameters: extractSymbolParameters(sym),
        },
        data: {
          name: sym.name ?? "",
          label: sym.name ?? "",
          ruleName: sym.ruleName,
        },
        autoLayout: true,
      };

      resolveParentGroupEmbedding(node, sym, index, groupKinds, symbolIdToNodeId);
      enrichNodePresentation(node, config, sym);
      actualNodeIds.add(node.id);
      nodes.push(node);
      continue;
    }

    // ── Special case: State bubble rendering (driven by activeProjection.stateBubbleRules) ──
    if (STATE_BUBBLE_KINDS.has(sym.ruleName)) {
      const stateChildren = compartmentsByParent.get(sym.id) ?? [];
      const actionLines: string[] = [];
      for (const child of stateChildren) {
        if (child.ruleName === "StateActionUsage" || child.ruleName === "ActionUsage") {
          const label = child.name ?? "";
          if (label) actionLines.push(label);
        }
      }

      const childSymbols = index.childrenOf.get(sym.id) ?? [];
      for (const childId of childSymbols) {
        const childSym = index.symbols.get(childId);
        if (!childSym) continue;
        const fm = childSym.metadata?.["fieldName"];
        if (fm === "entry" || fm === "do" || fm === "exit") {
          actionLines.push(`${fm} / ${childSym.name ?? "..."}`);
        }
      }

      const hasCompartments = actionLines.length > 0;
      const LINE_HEIGHT = 18;
      const HEADER_H = 38;
      const bubbleWidth = Math.max(140, nameText.length * 9 + 40);
      const bubbleHeight = hasCompartments ? HEADER_H + actionLines.length * LINE_HEIGHT + 14 : 44;

      const stateMarkup: X6Markup[] = [
        { tagName: "rect", selector: "body" },
        { tagName: "text", selector: "label" },
      ];
      const stateAttrs: X6Attrs = {
        body: {
          fill: fillColor,
          stroke: strokeColor,
          strokeWidth: isDef ? 2.5 : 1.5,
          rx: 16,
          ry: 16,
          refWidth: "100%",
          refHeight: "100%",
        },
        label: {
          text: nameText,
          fill: labelColor,
          fontSize: 14,
          fontWeight: "bold",
          textAnchor: "middle",
          textVerticalAnchor: "top",
          refX: 0.5,
          refY: hasCompartments ? 8 : 14,
        },
      };

      if (hasCompartments) {
        stateMarkup.push({ tagName: "line", selector: "separator" });
        stateAttrs["separator"] = {
          x1: 0,
          y1: HEADER_H - 4,
          x2: bubbleWidth,
          y2: HEADER_H - 4,
          stroke: strokeColor,
          strokeWidth: 0.5,
        };
        for (let ai = 0; ai < actionLines.length; ai++) {
          const sel = `action_${ai}`;
          stateMarkup.push({ tagName: "text", selector: sel });
          stateAttrs[sel] = {
            text: actionLines[ai],
            fill: textColor,
            fontSize: 11,
            textAnchor: "start",
            textVerticalAnchor: "top",
            refX: 12,
            refY: HEADER_H + ai * LINE_HEIGHT,
          };
        }
      }

      const stateNode: PolyglotDiagramNode = {
        id: nodeId,
        x: 0,
        y: 0,
        width: bubbleWidth,
        height: bubbleHeight,
        angle: 0,
        opacity: 1,
        zIndex: 10,
        markup: stateMarkup,
        attrs: stateAttrs,
        shape: "rect",
        ports: { groups: {}, items: [] },
        properties: {
          name: sym.name ?? "",
          className: sym.ruleName,
          description: sym.name ?? "",
          parameters: extractSymbolParameters(sym),
        },
        data: {
          name: sym.name ?? "",
          label: sym.name ?? "",
          ruleName: sym.ruleName,
        },
        autoLayout: true,
      };

      resolveParentGroupEmbedding(stateNode, sym, index, groupKinds, symbolIdToNodeId);
      enrichNodePresentation(stateNode, config, sym);
      actualNodeIds.add(stateNode.id);
      nodes.push(stateNode);
      continue;
    }

    // ── Special case: Activity control nodes (driven by activeProjection.controlNodeRules) ──
    if (CONTROL_NODE_KINDS.has(sym.ruleName)) {
      const isForkJoin = sym.ruleName === "ForkNode" || sym.ruleName === "JoinNode";

      let controlMarkup: X6Markup[];
      let controlAttrs: X6Attrs;
      let controlWidth: number;
      let controlHeight: number;

      if (isForkJoin) {
        controlWidth = 120;
        controlHeight = 8;
        controlMarkup = [{ tagName: "rect", selector: "body" }];
        controlAttrs = {
          body: {
            fill: "#333",
            stroke: "#333",
            strokeWidth: 1,
            rx: 2,
            ry: 2,
            refWidth: "100%",
            refHeight: "100%",
          },
        };
      } else {
        controlWidth = 40;
        controlHeight = 40;
        controlMarkup = [
          { tagName: "polygon", selector: "body" },
          { tagName: "text", selector: "label" },
        ];
        controlAttrs = {
          body: {
            points: "20,0 40,20 20,40 0,20",
            fill: "#fff8e1",
            stroke: "#f9a825",
            strokeWidth: 1.5,
          },
          label: {
            text: nameText || (sym.ruleName === "DecisionNode" ? "?" : ""),
            fill: "#333",
            fontSize: 12,
            fontWeight: "bold",
            textAnchor: "middle",
            textVerticalAnchor: "middle",
            refX: 0.5,
            refY: 0.5,
          },
        };
      }

      const controlNode: PolyglotDiagramNode = {
        id: nodeId,
        x: 0,
        y: 0,
        width: controlWidth,
        height: controlHeight,
        angle: 0,
        opacity: 1,
        zIndex: 10,
        markup: controlMarkup,
        attrs: controlAttrs,
        shape: "rect",
        ports: { groups: {}, items: [] },
        properties: {
          name: sym.name ?? "",
          className: sym.ruleName,
          description: sym.name ?? "",
          parameters: extractSymbolParameters(sym),
        },
        data: {
          name: sym.name ?? "",
          label: sym.name ?? "",
          ruleName: sym.ruleName,
        },
        autoLayout: true,
      };

      resolveParentGroupEmbedding(controlNode, sym, index, groupKinds, symbolIdToNodeId);
      enrichNodePresentation(controlNode, config, sym);
      actualNodeIds.add(controlNode.id);
      nodes.push(controlNode);
      continue;
    }

    const isEllipse =
      nodeConfig.shape === "ellipse" ||
      config.node?.shape === "ellipse" ||
      sym.ruleName === "UseCaseDefinition" ||
      sym.ruleName === "UseCaseUsage" ||
      sym.ruleName === "IncludeUseCaseUsage";

    const hasExplicitVectorGlyph =
      sections.length === 0 &&
      config.node?.markup &&
      (config.node.shape === "ellipse" ||
        config.node.shape === "polygon" ||
        (Array.isArray(config.node.markup) &&
          config.node.markup.some(
            (m: X6Markup) =>
              m.selector === "actorHead" ||
              m.tagName === "polygon" ||
              m.tagName === "ellipse" ||
              m.selector === "actorSpine",
          )));

    if (isStructural && !hasExplicitVectorGlyph) {
      // ── Dynamic markup generation for compartmented BDD blocks & Use Cases ──
      const HEADER_HEIGHT = isEllipse ? 50 : 46;
      const LINE_HEIGHT = 18;
      const SECTION_PAD = 4;

      const markup: X6Markup[] = isEllipse
        ? [
            { tagName: "ellipse", selector: "body" },
            { tagName: "text", selector: "stereotype" },
            { tagName: "text", selector: "label" },
            ...(sections.length > 0 ? [{ tagName: "line", selector: "headerSep" }] : []),
          ]
        : [
            { tagName: "rect", selector: "body" },
            { tagName: "path", selector: "headerBody" },
            { tagName: "text", selector: "stereotype" },
            { tagName: "text", selector: "label" },
            { tagName: "line", selector: "headerSep" },
          ];

      const rawShortName = sym.attributes?.["shortName"] ?? sym.metadata?.["shortName"];
      const shortName =
        typeof rawShortName === "string" &&
        rawShortName.trim().length > 0 &&
        rawShortName.trim().length <= 32 &&
        !rawShortName.includes(";") &&
        !rawShortName.includes("\n") &&
        !/^(attribute|part|port|def|item|action)\s+/i.test(rawShortName.trim())
          ? rawShortName.trim()
          : undefined;
      if (shortName && !isEllipse) {
        markup.push({ tagName: "rect", selector: "idBadgeRect" }, { tagName: "text", selector: "idBadgeText" });
      }

      const attrs: X6Attrs = {
        stereotype: {
          text: stereoText,
          fill: headerColor,
          fontSize: 10,
          fontStyle: "italic",
          textAnchor: "middle",
          textVerticalAnchor: "top",
          refX: 0.5,
          refY: isEllipse ? 10 : 7,
        },
        label: {
          text: nameText,
          fill: labelColor,
          fontSize: 13,
          fontWeight: "bold",
          textAnchor: "middle",
          textVerticalAnchor: "top",
          refX: 0.5,
          refY: isEllipse ? 28 : 24,
        },
      };

      let currentY = HEADER_HEIGHT;

      attrs["headerSep"] = {
        x1: 0,
        y1: currentY,
        x2: 999,
        y2: currentY,
        stroke: strokeColor,
        strokeWidth: 1,
      };

      const badgeWidth = shortName ? shortName.length * 6.8 + 12 : 0;
      let maxContentWidth = Math.max(
        size.width,
        nameText.length * 9.5 + 48,
        stereoText.length * 7.5 + 36,
        shortName ? nameText.length * 9.5 + badgeWidth * 2 + 36 : 0,
      );

      for (let si = 0; si < sections.length; si++) {
        const section = sections[si]!;
        const sepId = `sep_${si}`;
        const headerId = `secHead_${si}`;

        if (si > 0) {
          markup.push({ tagName: "line", selector: sepId });
          attrs[sepId] = {
            x1: 0,
            y1: currentY,
            x2: 999,
            y2: currentY,
            stroke: strokeColor,
            strokeWidth: 0.5,
          };
          currentY += 4;
        }

        currentY += SECTION_PAD;

        markup.push({ tagName: "text", selector: headerId });
        attrs[headerId] = {
          text: section.header.toLowerCase(),
          fill: secHeaderColor,
          fontSize: 10,
          fontWeight: "600",
          fontStyle: "italic",
          textAnchor: "middle",
          textVerticalAnchor: "top",
          refX: 0.5,
          refY: currentY,
        };
        currentY += 16;
        maxContentWidth = Math.max(maxContentWidth, section.header.length * 8 + 32);

        for (let ei = 0; ei < section.entries.length; ei++) {
          const entryId = `entry_${si}_${ei}`;
          let entryText = section.entries[ei]!;
          if (
            section.header === "constraints" ||
            section.header === "calculations" ||
            sym.ruleName?.includes("Constraint") ||
            sym.ruleName?.includes("Calculation")
          ) {
            entryText = formatMathExpression(entryText);
          } else if (sym.ruleName?.startsWith("State") && /^(entry|do|exit)\s+/i.test(entryText)) {
            entryText = entryText.replace(/^(entry|do|exit)\s+/i, "$1 / ");
          }

          markup.push({ tagName: "text", selector: entryId });
          attrs[entryId] = {
            text: entryText,
            fill: textColor,
            fontSize: 11,
            textAnchor: isEllipse ? "middle" : "start",
            textVerticalAnchor: "top",
            refX: isEllipse ? 0.5 : 16,
            refY: currentY,
          };
          currentY += LINE_HEIGHT;
          const entryWidth = entryText.length * (isEllipse ? 8.5 : 8.2) + 48;
          maxContentWidth = Math.max(maxContentWidth, entryWidth);
        }
        currentY += 4;
      }

      currentY += 6;

      const adjustedWidth = isEllipse
        ? Math.ceil(Math.max(size.width, maxContentWidth * 1.35 + 40, 200))
        : Math.ceil(maxContentWidth);
      const adjustedHeight = isEllipse
        ? Math.ceil(Math.max(size.height, currentY + 22, 80))
        : Math.max(size.height, currentY);
      const hasSections = sections.length > 0;

      if (!isEllipse) {
        const headerPath = `M 0 6 A 6 6 0 0 1 6 0 L ${adjustedWidth - 6} 0 A 6 6 0 0 1 ${adjustedWidth} 6 L ${adjustedWidth} ${HEADER_HEIGHT} L 0 ${HEADER_HEIGHT} Z`;

        attrs["headerBody"] = {
          d: hasSections ? headerPath : "",
          fill: hasSections ? fillColor : "transparent",
          stroke: "none",
        };
      }

      if (shortName && !isEllipse) {
        attrs["idBadgeRect"] = {
          x: adjustedWidth - badgeWidth - 8,
          y: 7,
          width: badgeWidth,
          height: 16,
          rx: 3,
          ry: 3,
          fill: strokeColor,
          stroke: "none",
        };
        attrs["idBadgeText"] = {
          text: shortName,
          fill: "#ffffff",
          fontSize: 9,
          fontWeight: "bold",
          textAnchor: "middle",
          textVerticalAnchor: "top",
          refX: adjustedWidth - badgeWidth / 2 - 8,
          refY: 9,
        };
      }

      const isParallel = sym.attributes?.["isParallel"] || sym.metadata?.["isParallel"];
      if (isParallel && hasSections && !isEllipse) {
        const midY = (HEADER_HEIGHT + adjustedHeight) / 2;
        markup.push({ tagName: "line", selector: "parallelRegionDivider" });
        attrs["parallelRegionDivider"] = {
          x1: 4,
          y1: midY,
          x2: adjustedWidth - 4,
          y2: midY,
          stroke: strokeColor,
          strokeWidth: 1,
          strokeDasharray: "4 3",
        };
      }

      if (isEllipse) {
        const calcChord = (y: number) => {
          const rx = adjustedWidth / 2;
          const ry = adjustedHeight / 2;
          const dy = y - ry;
          const ratio = Math.min(1, Math.abs(dy) / ry);
          const dx = rx * Math.sqrt(Math.max(0, 1 - ratio * ratio));
          return {
            x1: Math.round(rx - dx + 3),
            x2: Math.round(rx + dx - 3),
          };
        };

        if (attrs["headerSep"]) {
          const hChord = calcChord(HEADER_HEIGHT);
          attrs["headerSep"]["x1"] = hChord.x1;
          attrs["headerSep"]["x2"] = hChord.x2;
        }

        for (let si = 0; si < sections.length; si++) {
          const sepId = `sep_${si}`;
          if (attrs[sepId]) {
            const sChord = calcChord(Number(attrs[sepId]["y1"] ?? 0));
            attrs[sepId]["x1"] = sChord.x1;
            attrs[sepId]["x2"] = sChord.x2;
          }
        }
      } else {
        if (attrs["headerSep"]) {
          attrs["headerSep"]["x2"] = adjustedWidth;
        }
        for (let si = 0; si < sections.length; si++) {
          const sepId = `sep_${si}`;
          if (attrs[sepId]) {
            attrs[sepId]["x2"] = adjustedWidth;
          }
        }
      }

      if (isEllipse) {
        attrs["body"] = {
          fill: fillColor || "#fdf2f8",
          stroke: strokeColor || "#db2777",
          strokeWidth: isDef ? 1.5 : 1,
          cx: adjustedWidth / 2,
          cy: adjustedHeight / 2,
          rx: adjustedWidth / 2,
          ry: adjustedHeight / 2,
          refCx: "50%",
          refCy: "50%",
          refRx: "50%",
          refRy: "50%",
          ...(isDef ? {} : { strokeDasharray: "6 3" }),
        };
      } else {
        attrs["body"] = {
          fill: hasSections ? "#ffffff" : fillColor,
          stroke: strokeColor,
          strokeWidth: isDef ? 1.5 : 1,
          rx: 6,
          ry: 6,
          refWidth: "100%",
          refHeight: "100%",
        };
      }

      const node: PolyglotDiagramNode = {
        id: nodeId,
        x: 0,
        y: 0,
        width: adjustedWidth,
        height: adjustedHeight,
        angle: 0,
        opacity: 1,
        zIndex: 10,
        markup,
        attrs,
        shape: isEllipse ? "ellipse" : nodeConfig.shape,
        ports: {
          groups: nodeConfig.ports?.groups ?? {},
          items: [...(nodeConfig.ports?.items ?? [])],
        },
        properties: {
          name: sym.name ?? "",
          className: sym.ruleName,
          description: sym.name ?? "",
          parameters: extractSymbolParameters(sym),
        },
        compartments: sections,
        data: {
          name: sym.name ?? "",
          label: sym.name ?? "",
          ruleName: sym.ruleName,
          sections,
          multiplicity: sym.metadata?.["multiplicity"] ?? (sym.name?.includes("[") ? 2 : 1),
        },
        autoLayout: true,
      };

      resolveParentGroupEmbedding(node, sym, index, groupKinds, symbolIdToNodeId);

      if (config.role === "group") {
        node.zIndex = 1;
        node.data = { ...(node.data ?? {}), isContainer: true };
      }

      enrichNodePresentation(node, config, sym);
      actualNodeIds.add(node.id);
      nodes.push(node);
      continue;
    }

    // ── Non-structural nodes: use the static config as-is ──
    const compartmentText = "";
    const resolvedAttrs = resolveTemplates(nodeConfig.attrs, sym, compartmentText);

    let adjustedHeight = size.height;
    let adjustedWidth = Math.ceil(Math.max(size.width, nameText.length * 9.5 + 40));

    if (resolvedAttrs && !compartmentText) {
      if (resolvedAttrs["separator"]) {
        resolvedAttrs["separator"]["display"] = "none";
      }
      if (resolvedAttrs["compartment"]) {
        resolvedAttrs["compartment"]["display"] = "none";
      }
      if (!hasExplicitVectorGlyph && config.role !== "group") {
        adjustedHeight = Math.min(adjustedHeight, 50);
      }
    }
    if (resolvedAttrs?.["label"] && nameText) {
      resolvedAttrs["label"]["text"] = nameText;
    }
    if (resolvedAttrs?.["tabLabel"] && nameText) {
      resolvedAttrs["tabLabel"]["text"] = nameText;
    }
    if (config.role === "group" && resolvedAttrs?.["tab"]) {
      const tabWidth = Math.max(120, Math.ceil((nameText.length + 4) * 8.5));
      resolvedAttrs["tab"]["width"] = tabWidth;
      resolvedAttrs["tab"]["height"] = 32;
      resolvedAttrs["tab"]["fill"] = resolvedAttrs["tab"]["fill"] || "#f1f5f9";
      resolvedAttrs["tab"]["stroke"] = resolvedAttrs["tab"]["stroke"] || strokeColor || "#475569";
      adjustedWidth = Math.max(adjustedWidth, tabWidth + 24);
    }
    if (resolvedAttrs?.["separator"]) {
      resolvedAttrs["separator"]["x2"] = adjustedWidth;
    }
    if (isEllipse && resolvedAttrs?.["body"]) {
      resolvedAttrs["body"]["cx"] = adjustedWidth / 2;
      resolvedAttrs["body"]["cy"] = adjustedHeight / 2;
      resolvedAttrs["body"]["rx"] = adjustedWidth / 2;
      resolvedAttrs["body"]["ry"] = adjustedHeight / 2;
      resolvedAttrs["body"]["refCx"] = "50%";
      resolvedAttrs["body"]["refCy"] = "50%";
      resolvedAttrs["body"]["refRx"] = "50%";
      resolvedAttrs["body"]["refRy"] = "50%";
      if (resolvedAttrs["stereotype"]) {
        resolvedAttrs["stereotype"]["refX"] = 0.5;
        resolvedAttrs["stereotype"]["refY"] = Math.round(adjustedHeight * 0.28);
      }
      if (resolvedAttrs["label"]) {
        resolvedAttrs["label"]["refX"] = 0.5;
        resolvedAttrs["label"]["refY"] = Math.round(adjustedHeight * 0.55);
      }
    }

    const node: PolyglotDiagramNode = {
      id: nodeId,
      x: 0,
      y: 0,
      width: adjustedWidth,
      height: adjustedHeight,
      angle: 0,
      opacity: 1,
      zIndex: 10,
      markup: nodeConfig.markup ?? [],
      attrs: resolvedAttrs,
      shape: isEllipse ? "ellipse" : nodeConfig.shape,
      ports: {
        groups: nodeConfig.ports?.groups ?? {},
        items: [...(nodeConfig.ports?.items ?? [])],
      },
      properties: {
        name: sym.name ?? "",
        className: sym.ruleName,
        description: sym.name ?? "",
        parameters: extractSymbolParameters(sym),
      },
      data: {
        name: sym.name ?? "",
        label: sym.name ?? "",
        ruleName: sym.ruleName,
        sections,
        multiplicity: sym.metadata?.["multiplicity"] ?? (sym.name?.includes("[") ? 2 : 1),
      },
      autoLayout: true,
    };

    resolveParentGroupEmbedding(node, sym, index, groupKinds, symbolIdToNodeId);

    if (config.role === "group") {
      node.zIndex = 1;
      node.data = { ...(node.data ?? {}), isContainer: true };
    }

    enrichNodePresentation(node, config, sym);
    actualNodeIds.add(node.id);
    nodes.push(node);
  }

  return { nodes, actualNodeIds };
}
