// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DiagramNode, X6Markup } from "@modelscript/diagram/protocol";
import { evaluateIconWasm } from "../annotation-evaluator.js";
import type { IDiagram, IGraphicItem, IIcon, ModelicaClassInstance } from "../types.js";
import { renderDiagramX6, renderGraphicItemX6 } from "./x6-renderer.js";

export function buildLayerBackgroundAndPrimitives(
  classInstance: ModelicaClassInstance,
  isIconMode: boolean,
  layerAnnotation: IDiagram | IIcon | null,
  csX: number,
  csY: number,
  bgWidth: number,
  bgHeight: number,
  nodes: DiagramNode[],
): X6Markup | null {
  let diagramBackground: X6Markup | null = null;
  if (isIconMode) {
    // 1. Render inherited (extends) Icon graphics as non-editable frozen background layer
    const inheritedDefs: X6Markup[] = [];
    const inheritedItems: X6Markup[] = [];
    const visitedInherited = new Set<ModelicaClassInstance>();
    const collectInheritedIcons = (ci: ModelicaClassInstance) => {
      for (const ext of ci?.extendsClassInstances ?? []) {
        const base = ext?.["classInstance"] as ModelicaClassInstance | undefined;
        if (base && !visitedInherited.has(base)) {
          visitedInherited.add(base);
          collectInheritedIcons(base);
          const baseNode = base as { cstNode?: unknown; abstractSyntaxNode?: unknown } | null | undefined;
          const baseCst = baseNode?.cstNode ?? baseNode?.abstractSyntaxNode;
          const baseWasm = baseCst ? evaluateIconWasm(baseCst) : undefined;
          const baseIcon =
            baseWasm !== undefined
              ? baseWasm
              : typeof base.annotation === "function"
                ? (base.annotation("Icon") as IIcon | null)
                : null;
          if (baseIcon?.graphics) {
            for (const g of baseIcon.graphics) {
              inheritedItems.push(renderGraphicItemX6(g as IGraphicItem, inheritedDefs, base));
            }
          }
        }
      }
    };
    collectInheritedIcons(classInstance);
    if (inheritedItems.length > 0 || inheritedDefs.length > 0) {
      const children: X6Markup[] = [];
      if (inheritedDefs.length > 0) children.push({ tagName: "defs", children: inheritedDefs });
      children.push({ tagName: "g", children: inheritedItems });
      diagramBackground = {
        tagName: "svg",
        attrs: {
          width: "100%",
          height: "100%",
          viewBox: `${csX} ${csY} ${bgWidth} ${bgHeight}`,
          preserveAspectRatio: "none",
          overflow: "visible",
        },
        children,
      };
    }

    // 2. Emit ONLY own Icon.graphics primitives (never inherited shapes) as selectable/editable DiagramNodes
    const ciNode = classInstance as { cstNode?: unknown; abstractSyntaxNode?: unknown } | null | undefined;
    const ownCst = ciNode?.cstNode ?? ciNode?.abstractSyntaxNode;
    const ownWasmIcon = ownCst ? evaluateIconWasm(ownCst) : undefined;
    const ownGraphics = (
      ownCst !== undefined ? (ownWasmIcon?.graphics ?? []) : ((layerAnnotation as IIcon | null)?.graphics ?? [])
    ) as IGraphicItem[];
    const iconPrimitiveNodes: DiagramNode[] = [];
    for (let gi = 0; gi < ownGraphics.length; gi++) {
      const g = ownGraphics[gi]!;
      let minX = -20;
      let maxX = 20;
      let minY = -20;
      let maxY = 20;
      const gShape = g as IGraphicItem & {
        extent?: [[number, number], [number, number]] | undefined;
        points?: Array<[number, number]> | undefined;
      };
      const gExtent = gShape.extent;
      const gPoints = gShape.points;
      if (Array.isArray(gExtent) && gExtent.length >= 2) {
        minX = Math.min(gExtent[0][0], gExtent[1][0]);
        maxX = Math.max(gExtent[0][0], gExtent[1][0]);
        minY = Math.min(gExtent[0][1], gExtent[1][1]);
        maxY = Math.max(gExtent[0][1], gExtent[1][1]);
      } else if (Array.isArray(gPoints) && gPoints.length > 0) {
        minX = Math.min(...gPoints.map((p) => p[0]));
        maxX = Math.max(...gPoints.map((p) => p[0]));
        minY = Math.min(...gPoints.map((p) => p[1]));
        maxY = Math.max(...gPoints.map((p) => p[1]));
      }
      const origX = Array.isArray(g.origin) ? Number(g.origin[0]) || 0 : 0;
      const origY = Array.isArray(g.origin) ? Number(g.origin[1]) || 0 : 0;
      const nodeW = Math.max(4, maxX - minX);
      const nodeH = Math.max(4, maxY - minY);
      const nodeX = minX + origX;
      const nodeY = -(maxY + origY);
      const vbX = minX;
      const vbY = -maxY;

      const itemDefs: X6Markup[] = [];
      const itemShape = renderGraphicItemX6(g, itemDefs, classInstance);
      const svgChildren: X6Markup[] = [];
      if (itemDefs.length > 0) svgChildren.push({ tagName: "defs", children: itemDefs });
      svgChildren.push(itemShape);

      iconPrimitiveNodes.push({
        id: `__icon_gfx_${gi}`,
        x: nodeX,
        y: nodeY,
        width: nodeW,
        height: nodeH,
        angle: typeof g.rotation === "number" ? -g.rotation : 0,
        opacity: 1,
        zIndex: gi + 1,
        markup: {
          tagName: "svg",
          attrs: {
            width: nodeW,
            height: nodeH,
            viewBox: `${vbX} ${vbY} ${nodeW} ${nodeH}`,
            preserveAspectRatio: "none",
            overflow: "visible",
          },
          children: svgChildren,
        },
        ports: { items: [], groups: {} },
        properties: {
          name: `${g["@type"]} #${gi + 1}`,
          className: g["@type"],
          classKind: "iconGraphic",
          description: "",
          parameters: [],
        },
        data: {
          isIconPrimitive: true,
          primitiveIndex: gi,
          primitiveType: g["@type"],
          primitive: g,
          diagramType: "icon",
        },
      });
    }
    if (iconPrimitiveNodes.length > 0) {
      // Place graphic primitives behind connector port nodes
      nodes.unshift(...iconPrimitiveNodes);
    }
  } else if (layerAnnotation) {
    diagramBackground = renderDiagramX6(classInstance, layerAnnotation as IDiagram);
  }
  return diagramBackground;
}
