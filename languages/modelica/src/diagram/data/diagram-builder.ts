// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  ComponentPropertyData,
  DiagramData,
  DiagramNode,
  DiagramPort,
  DiagramPortSignature,
  X6Markup,
} from "@modelscript/diagram/protocol";
import { ModelicaClassKind, ModelicaVariability } from "../../types.js";
import { evaluateCondition } from "../annotation-evaluator.js";
import { computeHeight, computeIconPlacement, computePortPlacement, computeTransform, computeWidth, convertPoint } from "../svg.js";
import type { IDiagram, IIcon, ILine, IPlacement, ModelicaClassInstance, ModelicaComponentInstance } from "../types.js";
import { buildDiagramEdges, healEdgesAndAppendSolderDots } from "./diagram-edges.js";
import { buildLayerBackgroundAndPrimitives } from "./diagram-layers.js";
import {
  collectAllConnectEquations,
  extractModelicaPortSignature,
  inferModelicaDomainColor,
} from "./ports-and-domains.js";
import {
  collectAllComponents,
  hasTrailingNumericArraySubscript,
  yieldToEventLoop,
  type DataQueryDbLike,
  type DataSymbolEntryLike,
} from "./shared.js";
import { renderIconX6 } from "./x6-renderer.js";
import { hasGraphicElements, unflipText, unrotateText } from "./x6-styling.js";

interface StaticPortTemplate {
  connector: ModelicaComponentInstance;
  connectorTransform: NonNullable<ReturnType<typeof computePortPlacement>>;
  connectorMarkup: X6Markup;
  connCenterX: number;
  connCenterY: number;
}

const staticPortTemplatesCache = new WeakMap<ModelicaClassInstance, StaticPortTemplate[]>();

export async function buildDiagramData(
  classInstance: ModelicaClassInstance,
  diagramType?: string,
): Promise<DiagramData> {
  const isIconMode = diagramType?.toLowerCase() === "icon";
  const nodes: DiagramNode[] = [];

  // Gather components (including inherited ones)
  const ownComponentNames = new Set<string>(
    Array.isArray(classInstance?.components)
      ? classInstance.components.map((c: { name?: string }) => String(c?.name ?? "")).filter(Boolean)
      : [],
  );
  const components: ModelicaComponentInstance[] = classInstance ? collectAllComponents(classInstance) : [];
  if (components.length === 0 && classInstance?.db && classInstance.id !== undefined) {
    const db = classInstance.db as DataQueryDbLike;
    const children = db.childrenOf ? (db.childrenOf(classInstance.id) ?? []) : [];
    for (const child of children) {
      if (child.kind === "Component" || child.kind === "Variable") {
        const childClassId = db.query ? (db.query("classInstance", child.id) as number | null | undefined) : null;
        const childClassEntry = childClassId != null && db.symbol ? db.symbol(childClassId) : null;
        components.push({
          name: child.name,
          annotation: () => null,
          classInstance: childClassEntry
            ? {
                id: childClassId ?? undefined,
                db,
                entry: childClassEntry,
                name: childClassEntry.name,
                compositeName:
                  child.metadata?.typeSpecifier || childClassEntry.metadata?.typeSpecifier || childClassEntry.name,
                classKind: childClassEntry.metadata?.classKind ?? childClassEntry.classKind,
                annotation: () => null,
                components: [],
                extendsClassInstances: [],
              }
            : null,
          annotations: [],
          declaration: child,
        });
      }
    }
  }

  // Pre-gather all connect equations (including inherited ones)
  const connectEquations = !isIconMode && classInstance ? collectAllConnectEquations(classInstance) : [];
  const classObj = classInstance as
    { context?: unknown; entry?: { resourceId?: string }; db?: { cstNode?: unknown } } | null | undefined;
  const isRealClass = Boolean(classObj?.context || classObj?.entry?.resourceId || classObj?.db?.cstNode);

  let lastYield = performance.now();
  // Build nodes for each component
  for (let _ci = 0; _ci < components.length; _ci++) {
    const component = components[_ci]!;
    if (!component.name) continue;

    // Yield cooperatively to the event loop when work budget is exceeded (20ms)
    // so the LSP worker remains responsive without incurring 1-4ms timer penalties per component.
    if (performance.now() - lastYield > 20) {
      await yieldToEventLoop();
      lastYield = performance.now();
    }

    const placement =
      typeof component?.annotation === "function" ? (component.annotation("Placement") as IPlacement | null) : null;
    const compDecl = component.declaration as DataSymbolEntryLike | undefined;
    const compEntry = component["entry"] as DataSymbolEntryLike | undefined;
    const compClassEntry = component.classInstance?.["entry"] as DataSymbolEntryLike | undefined;
    if (isIconMode) {
      const compCi = component.classInstance;
      const compKind = compCi?.classKind ?? compClassEntry?.metadata?.classKind;
      const compPrefix = compClassEntry?.metadata?.classPrefixes;
      const isConnector =
        compKind === ModelicaClassKind.CONNECTOR ||
        compKind === ModelicaClassKind.EXPANDABLE_CONNECTOR ||
        Boolean(compPrefix?.includes("connector"));
      const isProtected = Boolean(
        component["isProtected"] ||
        compDecl?.isProtected ||
        compDecl?.metadata?.isProtected ||
        compEntry?.metadata?.isProtected ||
        component["visibility"] === "protected" ||
        compDecl?.visibility === "protected",
      );
      if (!isConnector || isProtected) {
        continue;
      }
    } else if (isRealClass && (!placement || (!placement.transformation && placement.iconTransformation))) {
      continue;
    }

    const condition = evaluateCondition(component, classInstance);
    if (isIconMode && condition === false) continue;

    const componentClassInstance = component.classInstance;
    const isUnresolved = !componentClassInstance;

    let componentTransform = isIconMode
      ? computePortPlacement(component, placement)
      : computeIconPlacement(component, placement);
    if (!componentTransform && placement && (placement.transformation || !placement.iconTransformation)) {
      const icon =
        typeof componentClassInstance?.annotation === "function"
          ? (componentClassInstance.annotation("Icon") as IIcon | null)
          : null;
      componentTransform = computeTransform(
        placement.transformation ?? {
          "@type": "Transformation",
          extent: [
            [-10, -10],
            [10, 10],
          ],
          origin: [0, 0],
        },
        icon?.coordinateSystem,
      );
    }
    const autoLayout = !componentTransform;
    if (!componentTransform) {
      // In real parsed Modelica classes from MSL / source code, components without a diagram
      // transformation (e.g. outer scoping declarations like 'system', parameters, variables,
      // or icon-only connectors) are never diagram nodes in OpenModelica or the Modelica spec.
      if (isRealClass) {
        continue;
      }

      if (placement) {
        // Has a Placement annotation, but no diagram transformation (e.g. icon-only port)
        continue;
      }

      const kind = componentClassInstance?.classKind ?? compClassEntry?.metadata?.classKind;
      const classPrefix = compClassEntry?.metadata?.classPrefixes;
      const isOuter =
        Boolean(component["isOuter"]) ||
        Boolean(compDecl?.isOuter) ||
        Boolean(compEntry?.metadata?.isOuter) ||
        component.name === "system";
      const isParam =
        component["variability"] === ModelicaVariability.PARAMETER ||
        compDecl?.variability === "parameter" ||
        compEntry?.metadata?.variability === "parameter" ||
        compEntry?.metadata?.typePrefixes?.includes("parameter");
      const isExcludedKind =
        kind === ModelicaClassKind.TYPE ||
        kind === ModelicaClassKind.FUNCTION ||
        kind === ModelicaClassKind.RECORD ||
        kind === ModelicaClassKind.PACKAGE ||
        kind === ModelicaClassKind.CONNECTOR ||
        Boolean(classPrefix?.includes("package")) ||
        Boolean(classPrefix?.includes("connector")) ||
        Boolean(classPrefix?.includes("type")) ||
        Boolean(classPrefix?.includes("function")) ||
        Boolean(classPrefix?.includes("record"));
      const resolvedTypeName = componentClassInstance?.name ?? component.typeName;
      const isPrimitive = Boolean(
        resolvedTypeName &&
        [
          "Real",
          "Integer",
          "Boolean",
          "String",
          "ExternalObject",
          "Voltage",
          "Current",
          "Resistance",
          "Frequency",
          "Angle",
          "Inductance",
          "Capacitance",
          "Power",
        ].includes(resolvedTypeName),
      );

      if (isOuter || isParam || isExcludedKind || isPrimitive) {
        continue;
      }

      const icon = componentClassInstance?.annotation
        ? (componentClassInstance.annotation("Icon", component) as IIcon | null)
        : null;
      const naturalWidth = computeWidth(icon?.coordinateSystem?.extent) || 200;
      const naturalHeight = computeHeight(icon?.coordinateSystem?.extent) || 200;
      const scaleX = 20 / naturalWidth;
      const scaleY = 20 / naturalHeight;
      componentTransform = {
        originX: 0,
        originY: 0,
        rotate: 0,
        scaleX,
        scaleY,
        translateX: -(naturalWidth * scaleX) / 2,
        translateY: -(naturalHeight * scaleY) / 2,
        width: naturalWidth * scaleX,
        height: naturalHeight * scaleY,
      };
    }

    const absScaleX = Math.abs(componentTransform.scaleX);
    const absScaleY = Math.abs(componentTransform.scaleY);
    const absWidth = Math.abs(componentTransform.width);
    const absHeight = Math.abs(componentTransform.height);
    const flipX = componentTransform.scaleX < 0;
    const flipY = componentTransform.scaleY < 0;
    const needsMarkupMutation = flipX || flipY || componentTransform.rotate !== 0;

    let componentMarkup: X6Markup;
    if (isUnresolved) {
      componentMarkup = {
        tagName: "g",
        children: [
          {
            tagName: "rect",
            attrs: {
              x: 0,
              y: 0,
              width: absWidth,
              height: absHeight,
              fill: "#fee2e2",
              stroke: "#ef4444",
              strokeWidth: 1.5,
              strokeDasharray: "4 2",
              rx: 4,
            },
          },
          {
            tagName: "text",
            attrs: {
              x: absWidth / 2,
              y: absHeight / 2 + 3,
              "text-anchor": "middle",
              fill: "#dc2626",
              "font-size": Math.max(6, Math.min(10, absHeight * 0.4)),
              "font-family": "sans-serif",
              "font-weight": "bold",
              stroke: "none",
            },
            textContent: component.name ?? "?",
          },
        ],
      };
    } else {
      componentMarkup = renderIconX6(
        componentClassInstance,
        component,
        false,
        undefined,
        needsMarkupMutation,
        Math.min(absScaleX, absScaleY),
      );
      const compClsKind = componentClassInstance?.classKind ?? compClassEntry?.metadata?.classKind;
      const compIsConnector =
        compClsKind === ModelicaClassKind.CONNECTOR || compClsKind === ModelicaClassKind.EXPANDABLE_CONNECTOR;
      if (!isIconMode && !compIsConnector && !hasGraphicElements(componentMarkup)) {
        const typeLabel =
          componentClassInstance?.compositeName ||
          compDecl?.metadata?.typeSpecifier ||
          component.typeName ||
          componentClassInstance?.name ||
          "Model";
        const labelFont = Math.max(7, Math.min(11, absHeight * 0.24));
        componentMarkup = {
          tagName: "g",
          children: [
            {
              tagName: "rect",
              attrs: {
                x: 0,
                y: 0,
                width: absWidth,
                height: absHeight,
                fill: "#f1f5f9",
                stroke: "#64748b",
                strokeWidth: 1.5,
                rx: 4,
                ry: 4,
              },
            },
            {
              tagName: "text",
              attrs: {
                x: absWidth / 2,
                y: absHeight / 2 + (absHeight >= 32 ? -2 : 3),
                "text-anchor": "middle",
                fill: "#0f172a",
                "font-size": labelFont,
                "font-family": "sans-serif",
                "font-weight": "600",
                stroke: "none",
              },
              textContent: component.name ?? "",
            },
            ...(absHeight >= 32
              ? [
                  {
                    tagName: "text",
                    attrs: {
                      x: absWidth / 2,
                      y: absHeight / 2 + labelFont + 2,
                      "text-anchor": "middle",
                      fill: "#64748b",
                      "font-size": Math.max(6, labelFont - 2),
                      "font-family": "sans-serif",
                      stroke: "none",
                    },
                    textContent: typeLabel,
                  },
                ]
              : []),
          ],
        };
      }
    }

    if (flipX || flipY) {
      const sx = flipX ? -1 : 1;
      const sy = flipY ? -1 : 1;
      unflipText(componentMarkup, sx, sy);
      const tx = flipX ? absWidth : 0;
      const ty = flipY ? absHeight : 0;
      componentMarkup = {
        tagName: "g",
        attrs: { transform: `translate(${tx}, ${ty}) scale(${sx}, ${sy})` },
        children: [componentMarkup],
      };
    }

    if (componentTransform.rotate !== 0) {
      // unflipText() precedes unrotateText() on <text>, so outer S * inner S = I before R(rot) runs;
      // keep text following the component orientation while flipping 180 deg when upside-down or top-to-bottom.
      unrotateText(componentMarkup, componentTransform.rotate, flipX !== flipY);
    }

    // Multi-instance array cascading stacked icons (e.g. Resistor R[5])
    const isArrayComponent =
      (Array.isArray(component["dimensions"]) && component["dimensions"].length > 0) ||
      (Array.isArray(component["arraySubscripts"]) && component["arraySubscripts"].length > 0) ||
      hasTrailingNumericArraySubscript(component.name ?? "");
    if (isArrayComponent) {
      componentMarkup = {
        tagName: "g",
        children: [
          {
            tagName: "rect",
            attrs: {
              x: 4,
              y: -4,
              width: absWidth,
              height: absHeight,
              fill: "none",
              stroke: "#94a3b8",
              strokeWidth: 1,
              strokeDasharray: "2 2",
              rx: 2,
            },
          },
          {
            tagName: "rect",
            attrs: {
              x: 8,
              y: -8,
              width: absWidth,
              height: absHeight,
              fill: "none",
              stroke: "#94a3b8",
              strokeWidth: 1,
              strokeDasharray: "2 2",
              rx: 2,
            },
          },
          componentMarkup,
        ],
      };
    }

    // Helper: synthesize interactive ports referenced in connect() for unresolved or expandable components
    const ports: DiagramPort[] = [];
    const appendSynthesizedConnectPorts = (existingIds?: Set<string>) => {
      const referencedPorts = new Map<string, { x?: number; y?: number }>();
      const compName = component.name ?? "";
      const extractPortSegment = (ref: string | undefined): string | null => {
        if (!ref || !compName) return null;
        let rawSeg: string | null = null;
        if (ref.startsWith(`${compName}.`)) {
          rawSeg = ref.substring(compName.length + 1).split(".")[0] ?? null;
        } else if (ref.startsWith(`${compName}[`)) {
          const closeIdx = ref.indexOf("].");
          if (closeIdx > compName.length) {
            rawSeg = ref.substring(closeIdx + 2).split(".")[0] ?? null;
          }
        }
        if (!rawSeg) return null;
        const brIdx = rawSeg.indexOf("[");
        return brIdx >= 0 ? rawSeg.slice(0, brIdx).trim() : rawSeg.trim();
      };
      for (const eq of connectEquations) {
        const p1 = eq.lhs ?? eq.componentReference1?.parts?.map((c) => c.identifier?.text ?? c.text ?? "").join(".");
        const p2 = eq.rhs ?? eq.componentReference2?.parts?.map((c) => c.identifier?.text ?? c.text ?? "").join(".");
        const line: ILine | null = typeof eq.annotation === "function" ? (eq.annotation("Line") as ILine | null) : null;
        const linePoints = line?.points;
        const port1 = extractPortSegment(typeof p1 === "string" ? p1 : undefined);
        if (port1 && !existingIds?.has(port1) && !referencedPorts.has(port1)) {
          let hint: { x?: number; y?: number } = {};
          if (linePoints && linePoints.length > 0) {
            const [px, py] = convertPoint(linePoints[0]!);
            hint = { x: px, y: py };
          }
          referencedPorts.set(port1, hint);
        }
        const port2 = extractPortSegment(typeof p2 === "string" ? p2 : undefined);
        if (port2 && !existingIds?.has(port2) && !referencedPorts.has(port2)) {
          let hint: { x?: number; y?: number } = {};
          if (linePoints && linePoints.length > 0) {
            const [px, py] = convertPoint(linePoints[linePoints.length - 1]!);
            hint = { x: px, y: py };
          }
          referencedPorts.set(port2, hint);
        }
      }
      if (isUnresolved && referencedPorts.size === 0 && (!existingIds || existingIds.size === 0)) {
        referencedPorts.set("p", {});
        referencedPorts.set("n", {});
      }
      const nodeX = componentTransform.translateX;
      const nodeY = componentTransform.translateY;
      let idx = existingIds ? existingIds.size : 0;
      const total = Math.max(1, referencedPorts.size);
      for (const [portName, hint] of referencedPorts.entries()) {
        let portX = idx % 2 === 0 ? 0 : absWidth;
        let portY = total > 1 ? ((idx + 1) * absHeight) / (total + 1) : absHeight / 2;
        if (typeof hint.x === "number" && typeof hint.y === "number") {
          const relX = hint.x - nodeX;
          const relY = hint.y - nodeY;
          if (relX >= -5 && relX <= absWidth + 5 && relY >= -5 && relY <= absHeight + 5) {
            portX = Math.max(0, Math.min(absWidth, relX));
            portY = Math.max(0, Math.min(absHeight, relY));
          }
        }
        ports.push({
          id: portName,
          group: "absolute",
          args: { x: portX, y: portY, angle: 0 },
          markup: {
            tagName: "rect",
            attrs: {
              width: 8,
              height: 8,
              x: -4,
              y: -4,
              fill: isUnresolved ? "#ef4444" : "#3b82f6",
              magnet: "true",
            },
          },
        });
        idx++;
      }
    };

    // Build ports
    if (isUnresolved) {
      appendSynthesizedConnectPorts();
    } else if (componentClassInstance) {
      let portTemplates = staticPortTemplatesCache.get(componentClassInstance);
      if (!portTemplates) {
        portTemplates = [];
        for (const connector of collectAllComponents(componentClassInstance)) {
          const connPlacement =
            typeof connector?.annotation === "function"
              ? (connector.annotation("Placement") as IPlacement | null)
              : null;
          if (!connPlacement) continue;
          if (
            connPlacement.iconVisible === false ||
            (connPlacement.iconVisible === undefined && connPlacement.visible === false)
          ) {
            continue;
          }
          const connectorClassInstance = connector.classInstance;
          if (
            connectorClassInstance &&
            connectorClassInstance["classKind"] !== ModelicaClassKind.CONNECTOR &&
            connectorClassInstance["classKind"] !== ModelicaClassKind.EXPANDABLE_CONNECTOR &&
            connectorClassInstance["classKind"] !== undefined
          ) {
            continue;
          }
          const connectorTransform = computePortPlacement(connector, connPlacement);
          if (!connectorTransform) continue;

          let connectorMarkup = connectorClassInstance
            ? renderIconX6(connectorClassInstance, undefined, false, undefined, false)
            : null;
          if (!connectorMarkup) {
            const domainColor = inferModelicaDomainColor(connector.name ?? "", undefined, componentClassInstance);
            const colorStr = `rgb(${domainColor[0]}, ${domainColor[1]}, ${domainColor[2]})`;
            connectorMarkup = {
              tagName: "rect",
              attrs: {
                x: -5,
                y: -5,
                width: 10,
                height: 10,
                fill: colorStr,
                stroke: colorStr,
                "stroke-width": 1,
              },
            };
          }
          const a = connectorTransform.rotate * (Math.PI / 180);
          const extCenterOffX =
            connectorTransform.translateX - connectorTransform.originX + connectorTransform.width / 2;
          const extCenterOffY =
            connectorTransform.translateY - connectorTransform.originY + connectorTransform.height / 2;
          const connCenterX = connectorTransform.originX + extCenterOffX * Math.cos(a) - extCenterOffY * Math.sin(a);
          const connCenterY = connectorTransform.originY + extCenterOffX * Math.sin(a) + extCenterOffY * Math.cos(a);
          portTemplates.push({
            connector,
            connectorTransform,
            connectorMarkup,
            connCenterX,
            connCenterY,
          });
        }
        staticPortTemplatesCache.set(componentClassInstance, portTemplates);
      }

      for (const tpl of portTemplates) {
        const { connector, connectorTransform, connectorMarkup, connCenterX, connCenterY } = tpl;
        const connectorCondition = evaluateCondition(connector, component);
        if (connectorCondition === false) continue;

        const portWidth = connectorTransform.width * absScaleX;
        const portHeight = connectorTransform.height * absScaleY;
        const desiredCenterX =
          absWidth / 2 + (connCenterX - (componentTransform.csMidX ?? 0)) * componentTransform.scaleX;
        const desiredCenterY =
          absHeight / 2 + (connCenterY - (componentTransform.csMidY ?? 0)) * componentTransform.scaleY;

        const connFlipX = connectorTransform.scaleX < 0;
        const connFlipY = connectorTransform.scaleY < 0;
        const totalFlipX = Boolean(flipX) !== connFlipX;
        const totalFlipY = Boolean(flipY) !== connFlipY;
        const hasOddFlip = Boolean(flipX) !== Boolean(flipY);
        const portAngle = hasOddFlip ? -connectorTransform.rotate : connectorTransform.rotate;
        const portIconChildren =
          totalFlipX || totalFlipY
            ? [
                {
                  tagName: "g",
                  attrs: {
                    transform: `translate(${totalFlipX ? portWidth : 0}, ${totalFlipY ? portHeight : 0}) scale(${totalFlipX ? -1 : 1}, ${totalFlipY ? -1 : 1})`,
                  },
                  children: [connectorMarkup],
                },
              ]
            : [connectorMarkup];

        const portConnectorType = connector.classInstance?.compositeName || connector.classInstance?.name || undefined;
        const portSignature = extractModelicaPortSignature(connector, component);
        ports.push({
          id: connector.name ?? "",
          group: "absolute",
          ...(portConnectorType ? { connectorType: portConnectorType } : {}),
          ...(portSignature ? { portSignature } : {}),
          args: { x: desiredCenterX, y: desiredCenterY, angle: portAngle },
          markup: {
            tagName: "g",
            children: [
              {
                tagName: "rect",
                attrs: {
                  x: -portWidth / 2,
                  y: -portHeight / 2,
                  width: portWidth,
                  height: portHeight,
                  fill: "transparent",
                  stroke: "none",
                  cursor: "crosshair",
                },
              },
              {
                tagName: "svg",
                children: portIconChildren,
                attrs: {
                  x: -portWidth / 2,
                  y: -portHeight / 2,
                  width: portWidth,
                  height: portHeight,
                  style: "overflow: visible",
                },
              },
            ],
            attrs: {
              magnet: "true",
              x: -portWidth / 2,
              y: -portHeight / 2,
              width: portWidth,
              height: portHeight,
              style: `overflow: visible${connectorCondition === undefined ? "; opacity: 0.5" : ""}`,
            },
          },
        });
      }

      const compClassPrefixes = compClassEntry?.metadata?.classPrefixes;
      const isExpandableConnector =
        componentClassInstance.classKind === ModelicaClassKind.EXPANDABLE_CONNECTOR ||
        Boolean(compClassPrefixes?.includes("expandable")) ||
        Boolean(componentClassInstance["isExpandable"]);
      if (isExpandableConnector) {
        const declaredPortIds = new Set(ports.map((p) => p.id).filter(Boolean));
        appendSynthesizedConnectPorts(declaredPortIds);
      }
    }

    const a = componentTransform.rotate * (Math.PI / 180);
    const relTranslateX = absWidth / 2 + componentTransform.translateX - componentTransform.originX;
    const relTranslateY = absHeight / 2 + componentTransform.translateY - componentTransform.originY;

    // Lightweight property metadata — expensive fields (parameters, docInfo,
    // docRevisions, iconSvg) are deferred to buildComponentProperties() and
    // loaded on-demand when the user clicks a node.
    const resolvedClassName =
      componentClassInstance?.compositeName ||
      compDecl?.metadata?.typeSpecifier ||
      component.typeName ||
      component.typeSpecifier ||
      componentClassInstance?.name ||
      "Unknown";

    const properties: ComponentPropertyData = {
      classKind: componentClassInstance?.classKind ?? "unknown",
      className: resolvedClassName,
      name: component.name ?? "",
      description: component.description ?? (isUnresolved ? "Unresolved component type" : ""),
      parameters: [],
    };
    const metaIconSvg = compClassEntry?.metadata?.iconSvg;
    const directIconSvg =
      typeof componentClassInstance?.["iconSvg"] === "string" ? componentClassInstance["iconSvg"] : undefined;
    if (metaIconSvg) {
      properties.iconSvg = metaIconSvg;
    } else if (directIconSvg) {
      properties.iconSvg = directIconSvg;
    }

    const compClassPrefixesForNode = compClassEntry?.metadata?.classPrefixes;
    const isTopLevelConnectorNode = Boolean(
      componentClassInstance &&
      (componentClassInstance.classKind === ModelicaClassKind.CONNECTOR ||
        componentClassInstance.classKind === ModelicaClassKind.EXPANDABLE_CONNECTOR ||
        compClassPrefixesForNode?.includes("connector")),
    );
    const topLevelPortSignature = isTopLevelConnectorNode ? extractModelicaPortSignature(component) : undefined;
    const insidePortSignature: DiagramPortSignature | undefined = topLevelPortSignature
      ? { ...topLevelPortSignature, isInsideConnector: true }
      : undefined;
    const nodeDataPayload: Record<string, unknown> = {
      ...(isIconMode && !ownComponentNames.has(component.name) ? { isInherited: true, readOnly: true } : {}),
      ...(isTopLevelConnectorNode ? { isInsideConnector: true, connectorType: resolvedClassName } : {}),
      ...(insidePortSignature ? { portSignature: insidePortSignature } : {}),
    };

    nodes.push({
      id: component.name,
      x: relTranslateX * Math.cos(a) - relTranslateY * Math.sin(a) - absWidth / 2 + componentTransform.originX,
      y: relTranslateX * Math.sin(a) + relTranslateY * Math.cos(a) - absHeight / 2 + componentTransform.originY,
      angle: componentTransform.rotate,
      width: absWidth,
      height: absHeight,
      zIndex: 10,
      opacity: placement?.visible === false ? 0 : condition === false || condition === undefined ? 0.5 : 1,
      markup: {
        tagName: "svg",
        children: [
          { tagName: "rect", attrs: { style: "fill: transparent; stroke:none", width: absWidth, height: absHeight } },
          componentMarkup,
        ],
        attrs: { preserveAspectRatio: "none", width: absWidth, height: absHeight, style: "overflow: visible" },
      },
      autoLayout,
      ports: {
        items: ports,
        groups: { absolute: { position: "absolute", zIndex: 100 } },
      },
      properties,
      ...(Object.keys(nodeDataPayload).length > 0 ? { data: nodeDataPayload } : {}),
    });
  }

  const edges = buildDiagramEdges(classInstance, nodes, components, connectEquations);

  // Coordinate system & background graphics (Icon layer vs Diagram layer)
  const layerAnnotation: IDiagram | IIcon | null =
    typeof classInstance?.annotation === "function"
      ? (classInstance.annotation(isIconMode ? "Icon" : "Diagram") as IDiagram | IIcon | null)
      : null;
  const ext0 = layerAnnotation?.coordinateSystem?.extent?.[0] ?? [-100, -100];
  const ext1 = layerAnnotation?.coordinateSystem?.extent?.[1] ?? [100, 100];
  const bgWidth = computeWidth(layerAnnotation?.coordinateSystem?.extent);
  const bgHeight = computeHeight(layerAnnotation?.coordinateSystem?.extent);
  const csX = Math.min(ext0[0], ext1[0]);
  const csY = -Math.max(ext0[1], ext1[1]);

  const diagramBackground = buildLayerBackgroundAndPrimitives(
    classInstance,
    isIconMode,
    layerAnnotation,
    csX,
    csY,
    bgWidth,
    bgHeight,
    nodes,
  );

  healEdgesAndAppendSolderDots(nodes, edges);

  return {
    nodes,
    edges,
    coordinateSystem: {
      x: csX,
      y: csY,
      width: bgWidth,
      height: bgHeight,
      extent: [ext0, ext1],
      grid: layerAnnotation?.coordinateSystem?.grid ?? [2, 2],
      preserveAspectRatio: layerAnnotation?.coordinateSystem?.preserveAspectRatio ?? true,
      initialScale: layerAnnotation?.coordinateSystem?.initialScale ?? 0.1,
      boundsStyle: {
        visible: true,
        stroke: "#999",
        strokeWidth: 1,
      },
      axesStyle: {
        visible: true,
        stroke: "#999",
        strokeWidth: 1,
        boundsOnly: false,
      },
    },
    diagramBackground,
    metadata: {
      language: "modelica",
      diagramType: isIconMode ? "icon" : "diagram",
      defaultConnector: "normal",
    },
  };
}
