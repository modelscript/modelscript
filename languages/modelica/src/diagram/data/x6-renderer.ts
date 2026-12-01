// SPDX-License-Identifier: AGPL-3.0-or-later

import type { X6Markup } from "@modelscript/diagram/protocol";
import {
  collapseAsciiWhitespace,
  expandModelicaTextMacros,
  isSignedAsciiNumberText,
} from "../../flattener/expressions/index.js";
import { ModelicaClassKind } from "../../types.js";
import { evaluateCondition, evaluateIconWasm, renderInheritedIconSvgWasm } from "../annotation-evaluator.js";
import {
  computeHeight,
  computePortPlacement,
  computeWidth,
  convertColor,
  convertPoint,
  convertSmoothPath,
} from "../svg.js";
import {
  EllipseClosure,
  FillPattern,
  Smooth,
  TextAlignment,
  TextStyle,
  type IBitmap,
  type IDiagram,
  type IEllipse,
  type IGraphicItem,
  type IIcon,
  type ILine,
  type IPlacement,
  type IPoint,
  type IPolygon,
  type IRectangle,
  type IText,
  type ModelicaClassInstance,
  type ModelicaComponentInstance,
} from "../types.js";
import { resolveModelicaBitmapUri } from "./bitmap-uri.js";
import { evaluateMacroExpression } from "./cst-macros.js";
import { postfixSvgDefRefs } from "./shared.js";
import {
  applyCoordinateSystemX6,
  applyLineStyleX6,
  bakeVectorEffect,
  hasGraphicElements,
  renderFilledShapeX6,
  x6MarkupToSvg,
} from "./x6-styling.js";

const iconCache = new Map<string, { svg: X6Markup; defs: X6Markup[] }>();
const standaloneIconSvgCache = new Map<string, string>();

/** Clear the cached icon markup. Call when MSL finishes loading or the model changes. */
export function clearIconCache() {
  iconCache.clear();
  standaloneIconSvgCache.clear();
}

export const MODELICA_PACKAGE_FALLBACK_INSTANCE: ModelicaClassInstance = {
  name: "Package",
  components: [],
  extendsClassInstances: [],
  connectEquations: [],
  annotation: (annName?: string) => {
    if (annName === "Icon") {
      return {
        "@type": "Icon",
        coordinateSystem: {
          "@type": "coordinateSystem",
          preserveAspectRatio: false,
          extent: [
            [-100, -100],
            [100, 100],
          ],
        },
        graphics: [
          {
            "@type": "Rectangle",
            lineColor: [200, 200, 200],
            fillColor: [248, 248, 248],
            fillPattern: FillPattern.HORIZONTAL_CYLINDER,
            extent: [
              [-100, -100],
              [100, 100],
            ],
            radius: 25,
          },
          {
            "@type": "Rectangle",
            lineColor: [128, 128, 128],
            extent: [
              [-100, -100],
              [100, 100],
            ],
            radius: 25,
          },
        ],
      };
    }
    return null;
  },
};

const ownOnlyCtxCache = new WeakMap<object, unknown>();
const STATIC_OWN_ONLY_CTX = Object.freeze({ ownOnly: true });

function getOwnOnlyCtx(componentInstance?: ModelicaComponentInstance): unknown {
  if (!componentInstance || typeof componentInstance !== "object") {
    return STATIC_OWN_ONLY_CTX;
  }
  let wrapped = ownOnlyCtxCache.get(componentInstance);
  if (!wrapped) {
    wrapped = Object.create(componentInstance, {
      ownOnly: { value: true, enumerable: true },
      _rawComponent: { value: componentInstance, enumerable: false },
    });
    ownOnlyCtxCache.set(componentInstance, wrapped);
  }
  return wrapped;
}

const staticIconClassCache = new WeakMap<object, boolean>();

function isClassIconStatic(ci: ModelicaClassInstance | null | undefined, visited?: Set<unknown>): boolean {
  if (!ci || typeof ci !== "object") return false;
  const cached = staticIconClassCache.get(ci);
  if (cached !== undefined) return cached;
  const seen = visited ?? new Set<unknown>();
  if (seen.has(ci)) return true;
  seen.add(ci);

  for (const ext of ci.extendsClassInstances ?? []) {
    const base = ext?.["classInstance"];
    if (base && !isClassIconStatic(base, seen)) {
      staticIconClassCache.set(ci, false);
      return false;
    }
  }

  let ownStatic = false;
  if (ci === MODELICA_PACKAGE_FALLBACK_INSTANCE) {
    ownStatic = true;
  } else {
    const ciNode = ci as
      | { cstNode?: { tree?: unknown; ptr?: number }; abstractSyntaxNode?: { tree?: unknown; ptr?: number } }
      | null
      | undefined;
    const cstNode = ciNode?.cstNode ?? ciNode?.abstractSyntaxNode;
    if (cstNode && cstNode.tree && typeof cstNode.ptr === "number" && cstNode.ptr > 0) {
      const wasmIcon = evaluateIconWasm(cstNode);
      if (wasmIcon !== undefined && wasmIcon !== null) {
        ownStatic = true;
        if (wasmIcon.graphics) {
          for (const g of wasmIcon.graphics) {
            if (g["@type"] === "Text") {
              const s = g.string ?? g.textString ?? "";
              if (typeof s === "string" && s.includes("%")) {
                ownStatic = false;
                break;
              }
            }
          }
        }
      }
    } else if (typeof (ci as { annotation?: (name: string) => unknown } | null)?.annotation === "function") {
      const metaIcon = (
        ci as { annotation: (name: string) => { graphics?: Array<Record<string, unknown>> } | null }
      ).annotation("Icon");
      if (metaIcon && Array.isArray(metaIcon.graphics)) {
        ownStatic = true;
        for (const g of metaIcon.graphics) {
          if (g["@type"] === "Text") {
            const s = (g["string"] ?? g["textString"] ?? "") as unknown;
            if (typeof s === "string" && s.includes("%")) {
              ownStatic = false;
              break;
            }
          }
        }
      }
    }
  }

  staticIconClassCache.set(ci, ownStatic);
  return ownStatic;
}

function cloneMarkupForTextTransform(node: X6Markup, isRootNode = true): X6Markup {
  if (!node || typeof node !== "object") return node;
  if (node.tagName === "text") {
    return {
      ...node,
      attrs: node.attrs ? { ...node.attrs } : undefined,
    };
  }
  if (!Array.isArray(node.children) || node.children.length === 0) {
    if (isRootNode) {
      return {
        ...node,
        attrs: node.attrs ? { ...node.attrs } : undefined,
        children: node.children ? [...node.children] : undefined,
      };
    }
    return node;
  }
  let childCloned = false;
  const nextChildren = new Array<X6Markup>(node.children.length);
  for (let i = 0; i < node.children.length; i++) {
    const child = node.children[i]!;
    const clonedChild = cloneMarkupForTextTransform(child, false);
    if (clonedChild !== child) {
      childCloned = true;
    }
    nextChildren[i] = clonedChild;
  }
  if (childCloned || isRootNode) {
    return {
      ...node,
      attrs: isRootNode && node.attrs ? { ...node.attrs } : node.attrs,
      children: nextChildren,
    };
  }
  return node;
}

export function renderDiagramX6(
  classInstance: ModelicaClassInstance,
  precomputedDiagram?: IDiagram | null,
): X6Markup | null {
  const defs: X6Markup[] = [];
  const graphicItems: X6Markup[] = [];

  function collectGraphics(ci: ModelicaClassInstance) {
    const extendsList = ci?.extendsClassInstances ?? [];
    for (const extendsClassInstance of extendsList) {
      if (extendsClassInstance?.["classInstance"]) {
        collectGraphics(extendsClassInstance["classInstance"]);
      }
    }
    const diagram: IDiagram | null =
      ci === classInstance && precomputedDiagram !== undefined
        ? precomputedDiagram
        : typeof ci?.annotation === "function"
          ? (ci.annotation("Diagram") as IDiagram | null)
          : null;
    if (diagram?.graphics) {
      for (const graphicItem of diagram.graphics) {
        graphicItems.push(renderGraphicItemX6(graphicItem, defs, ci));
      }
    }
  }

  collectGraphics(classInstance);
  if (graphicItems.length === 0 && defs.length === 0) return null;

  const diagram: IDiagram | null =
    precomputedDiagram !== undefined
      ? precomputedDiagram
      : typeof classInstance?.annotation === "function"
        ? (classInstance.annotation("Diagram") as IDiagram | null)
        : null;
  const [x1, y1] = convertPoint(diagram?.coordinateSystem?.extent?.[0], [-100, -100]);
  const [x2, y2] = convertPoint(diagram?.coordinateSystem?.extent?.[1], [100, 100]);
  const vbX = Math.min(x1, x2);
  const vbY = Math.min(y1, y2);
  const vbW = computeWidth(diagram?.coordinateSystem?.extent);
  const vbH = computeHeight(diagram?.coordinateSystem?.extent);

  const children: X6Markup[] = [];
  if (defs.length > 0) {
    children.push({ tagName: "defs", children: defs });
  }
  children.push({ tagName: "g", children: graphicItems });

  return {
    tagName: "svg",
    attrs: {
      width: "100%",
      height: "100%",
      viewBox: `${vbX} ${vbY} ${vbW} ${vbH}`,
      preserveAspectRatio: "none",
      overflow: "visible",
    },
    children,
  };
}

export function renderIconX6(
  classInstance: ModelicaClassInstance,
  componentInstance?: ModelicaComponentInstance,
  ports?: boolean,
  defs?: X6Markup[],
  clone = true,
  iconScale?: number,
): X6Markup {
  const isRoot = !defs;
  const localDefs = defs ?? [];
  const isTopLevel = !ports;
  const effectiveComponent =
    componentInstance && isTopLevel && isClassIconStatic(classInstance) ? undefined : componentInstance;
  const ciNameObj = classInstance as {
    fullName?: string;
    compositeName?: string;
    entry?: { fullName?: string; name?: string; resourceId?: string };
  };
  const qualifiedName =
    ciNameObj.compositeName ??
    ciNameObj.fullName ??
    ciNameObj.entry?.fullName ??
    (ciNameObj.entry?.resourceId ? `${ciNameObj.entry.resourceId}#${classInstance.id ?? classInstance.name}` : null) ??
    (classInstance.id !== undefined ? `id:${classInstance.id}` : classInstance.name);
  const identityKey = !effectiveComponent && isTopLevel && qualifiedName ? qualifiedName : null;
  const cacheKey = identityKey ? `${isRoot ? "r:" : "n:"}${identityKey}` : null;
  const canCache = Boolean(cacheKey);

  if (canCache && cacheKey) {
    const cached = iconCache.get(cacheKey);
    if (cached) {
      if (cached.defs && cached.defs.length > 0) {
        localDefs.push(...cached.defs);
      }
      // Return a targeted copy-on-write clone when caller may mutate root attrs or flip/rotate <text>
      const res = clone ? cloneMarkupForTextTransform(cached.svg, true) : cached.svg;
      if (isRoot && localDefs.length > 0 && res.children) {
        if (clone) {
          res.children.unshift({ tagName: "defs", children: localDefs });
          return res;
        }
        return {
          ...res,
          children: [{ tagName: "defs", children: localDefs }, ...res.children],
        };
      }
      return res;
    }
  }

  const defsStartLength = localDefs.length;
  const svg: X6Markup = {
    tagName: "svg",
    attrs: { width: "100%", height: "100%", style: "overflow: visible" },
    children: [],
  };

  const extendsList = classInstance.extendsClassInstances ?? [];
  let renderedBaseIcon = false;
  for (const extendsClassInstance of extendsList) {
    if (extendsClassInstance["classInstance"] && svg.children) {
      const baseCls = extendsClassInstance["classInstance"];
      const baseComp = isTopLevel && isClassIconStatic(baseCls) ? undefined : effectiveComponent;
      svg.children.push(renderIconX6(baseCls, baseComp, ports, localDefs, false, iconScale));
      renderedBaseIcon = true;
    } else if (
      extendsClassInstance.name &&
      (extendsClassInstance.name === "Modelica.Icons.Package" ||
        extendsClassInstance.name === "Icons.Package" ||
        extendsClassInstance.name.endsWith(".Icons.Package") ||
        extendsClassInstance.name.endsWith(".Package") ||
        extendsClassInstance.name === "Package") &&
      svg.children
    ) {
      svg.children.push(renderIconX6(MODELICA_PACKAGE_FALLBACK_INSTANCE, undefined, ports, localDefs));
      renderedBaseIcon = true;
    }
  }

  const hasExtends = extendsList.some((e) => e.classInstance) || renderedBaseIcon;

  const hasAnnotationFn = typeof classInstance.annotation === "function";
  let icon: IIcon | null = null;
  if (hasAnnotationFn) {
    if (hasExtends) {
      icon = (classInstance.annotation?.("Icon", getOwnOnlyCtx(effectiveComponent)) as IIcon | null) ?? null;
    } else {
      icon = (classInstance.annotation?.("Icon", effectiveComponent) as IIcon | null) ?? null;
    }
  }
  const coordSys = icon?.coordinateSystem ?? undefined;

  if (isRoot) {
    applyCoordinateSystemX6(svg, coordSys, true);
  }

  if (!icon && (!hasExtends || !svg.children || svg.children.length === 0)) {
    if (isRoot && localDefs.length > 0 && svg.children) {
      svg.children.unshift({ tagName: "defs", children: localDefs });
    }
    return svg;
  }

  if (!isRoot && coordSys) {
    applyCoordinateSystemX6(svg, coordSys, false);
  }

  const group: X6Markup = { tagName: "g", children: [] };
  if (group.children && icon?.graphics) {
    for (const graphicItem of icon.graphics ?? []) {
      group.children.push(renderGraphicItemX6(graphicItem, localDefs, classInstance, componentInstance, iconScale));
    }
  }

  if (ports && group.children) {
    for (const component of classInstance?.components ?? []) {
      const compPlacement =
        typeof component?.annotation === "function" ? (component.annotation("Placement") as IPlacement | null) : null;
      const condition = evaluateCondition(
        component,
        componentInstance ? { componentInstance, classInstance } : classInstance,
      );
      if (condition === false) continue;

      const connectorClassInstance = component.classInstance;
      if (
        !connectorClassInstance ||
        (connectorClassInstance["classKind"] !== ModelicaClassKind.CONNECTOR &&
          connectorClassInstance["classKind"] !== ModelicaClassKind.EXPANDABLE_CONNECTOR &&
          connectorClassInstance["classKind"] !== undefined)
      )
        continue;

      const connectorSvg = renderIconX6(connectorClassInstance, undefined, false, localDefs);
      if (connectorSvg) {
        const attrs = connectorSvg.attrs ?? {};
        connectorSvg.attrs = attrs;
        if (condition === undefined) attrs["opacity"] = 0.5;

        const transform = computePortPlacement(component, compPlacement);
        if (!transform) {
          attrs["visibility"] = "hidden";
          group.children.push(connectorSvg);
        } else {
          // Instead of translate/scale which CSS engines misinterpret on SVGs,
          // we use absolute viewport positioning (x, y, width, height) which is bulletproof.
          const w = Math.abs(transform.width);
          const h = Math.abs(transform.height);
          attrs["x"] = transform.translateX;
          attrs["y"] = transform.translateY;
          attrs["width"] = w;
          attrs["height"] = h;

          if (transform.rotate !== 0 || transform.scaleX < 0 || transform.scaleY < 0) {
            const rot =
              transform.rotate !== 0 ? `rotate(${transform.rotate}, ${transform.originX}, ${transform.originY}) ` : "";
            // If flipped, scale from the center of the port
            const cx = transform.translateX + w / 2;
            const cy = transform.translateY + h / 2;
            let flip = "";
            if (transform.scaleX < 0 || transform.scaleY < 0) {
              const sx = transform.scaleX < 0 ? -1 : 1;
              const sy = transform.scaleY < 0 ? -1 : 1;
              flip = `translate(${cx}, ${cy}) scale(${sx}, ${sy}) translate(${-cx}, ${-cy})`;
            }

            const wrapper: X6Markup = {
              tagName: "g",
              attrs: { transform: `${rot}${flip}`.trim() },
              children: [connectorSvg],
            };
            group.children.push(wrapper);
          } else {
            group.children.push(connectorSvg);
          }
        }
      }
    }
  }

  if (svg.children && group.children && group.children.length > 0) {
    svg.children.push(group);
  }

  if (isRoot && localDefs.length > 0 && svg.children) {
    svg.children.unshift({ tagName: "defs", children: localDefs });
  }

  if (canCache && cacheKey) {
    const defsAdded = localDefs.slice(defsStartLength);
    // We don't cache the root-injected `<defs>` element, we cache the raw svg + defsAdded
    // to allow the caller to handle defs injection consistently.
    if (isRoot && svg.children?.[0]?.tagName === "defs") {
      const svgWithoutDefs = { ...svg, children: svg.children.slice(1) };
      iconCache.set(cacheKey, { svg: svgWithoutDefs, defs: defsAdded });
    } else {
      iconCache.set(cacheKey, { svg, defs: defsAdded });
    }
  }

  return svg;
}

export function renderGraphicItemX6(
  graphicItem: IGraphicItem,
  defs: X6Markup[],
  classInstance?: ModelicaClassInstance,
  componentInstance?: ModelicaComponentInstance,
  iconScale?: number,
): X6Markup {
  let shape: X6Markup;
  switch (graphicItem["@type"]) {
    case "Bitmap":
      shape = renderBitmapX6(graphicItem as IBitmap, defs, classInstance);
      break;
    case "Ellipse":
      shape = renderEllipseX6(graphicItem as IEllipse, defs);
      break;
    case "Line":
      shape = renderLineX6(graphicItem as ILine);
      break;
    case "Polygon":
      shape = renderPolygonX6(graphicItem as IPolygon, defs);
      break;
    case "Rectangle":
      shape = renderRectangleX6(graphicItem as IRectangle, defs);
      break;
    case "Text":
      shape = renderTextX6(graphicItem as IText, classInstance, componentInstance, iconScale);
      break;
    default:
      return { tagName: "g", children: [] };
  }
  const [ox, oy] = convertPoint(graphicItem.origin, [0, 0]);
  const visibility = graphicItem.visible === undefined || graphicItem.visible === true ? "visible" : "hidden";

  return {
    tagName: "g",
    children: [shape],
    attrs: {
      visibility,
      transform: `translate(${ox}, ${oy}) rotate(${-(graphicItem.rotation ?? 0)})`,
    },
  };
}

function renderBitmapX6(graphicItem: IBitmap, defs: X6Markup[], classInstance?: ModelicaClassInstance): X6Markup {
  const [x1, y1] = convertPoint(graphicItem.extent?.[0], [-100, -100]);
  const [x2, y2] = convertPoint(graphicItem.extent?.[1], [100, 100]);
  const x = Math.min(x1, x2);
  const y = Math.min(y1, y2);
  let href = graphicItem.imageSource
    ? graphicItem.imageSource.startsWith("data:")
      ? graphicItem.imageSource
      : `data:image/png;base64,${graphicItem.imageSource}`
    : graphicItem.fileName;

  if (href && href.startsWith("modelica://")) {
    const resolved = resolveModelicaBitmapUri(href, classInstance);
    if (resolved) {
      href = resolved;
    }
  }

  const shape: X6Markup = {
    tagName: "image",
    attrs: {
      href: href ?? "",
      width: computeWidth(graphicItem.extent),
      height: computeHeight(graphicItem.extent),
      x,
      y,
    },
  };
  renderFilledShapeX6(shape, graphicItem, defs);
  return shape;
}

function renderEllipseX6(graphicItem: IEllipse, defs: X6Markup[]): X6Markup {
  const [cx1, cy1] = convertPoint(graphicItem.extent?.[0], [-100, -100]);
  const [cx2, cy2] = convertPoint(graphicItem.extent?.[1], [100, 100]);
  const rx = computeWidth(graphicItem.extent) / 2;
  const ry = computeHeight(graphicItem.extent) / 2;
  const cx = Math.min(cx1, cx2) + rx;
  const cy = Math.min(cy1, cy2) + ry;

  const startAngle = graphicItem.startAngle ?? 0;
  const endAngle = graphicItem.endAngle ?? 360;
  const deltaAngle = endAngle - startAngle;

  if (Math.abs(deltaAngle) < 360 && Math.abs(deltaAngle) > 1e-6 && graphicItem.extent) {
    const radStart = (startAngle * Math.PI) / 180;
    const radEnd = (endAngle * Math.PI) / 180;
    const xStart = cx + rx * Math.cos(radStart);
    const yStart = cy - ry * Math.sin(radStart);
    const xEnd = cx + rx * Math.cos(radEnd);
    const yEnd = cy - ry * Math.sin(radEnd);
    const largeArc = Math.abs(deltaAngle) > 180 ? 1 : 0;
    const sweep = deltaAngle >= 0 ? 0 : 1;
    const closure = graphicItem.closure ?? EllipseClosure.AUTOMATIC;
    const hasFill = graphicItem.fillPattern !== undefined && graphicItem.fillPattern !== FillPattern.NONE;
    const effectiveClosure =
      closure === EllipseClosure.AUTOMATIC ? (hasFill ? EllipseClosure.RADIAL : EllipseClosure.NONE) : closure;
    let d: string;
    if (effectiveClosure === EllipseClosure.RADIAL) {
      d = `M ${cx} ${cy} L ${xStart} ${yStart} A ${rx} ${ry} 0 ${largeArc} ${sweep} ${xEnd} ${yEnd} Z`;
    } else if (effectiveClosure === EllipseClosure.CHORD) {
      d = `M ${xStart} ${yStart} A ${rx} ${ry} 0 ${largeArc} ${sweep} ${xEnd} ${yEnd} Z`;
    } else {
      d = `M ${xStart} ${yStart} A ${rx} ${ry} 0 ${largeArc} ${sweep} ${xEnd} ${yEnd}`;
    }
    const shape: X6Markup = {
      tagName: "path",
      attrs: { d },
    };
    renderFilledShapeX6(shape, graphicItem, defs);
    if (effectiveClosure === EllipseClosure.NONE && shape.attrs) {
      shape.attrs["fill"] = "none";
      if (typeof shape.attrs["style"] === "string") {
        shape.attrs["style"] = shape.attrs["style"].replace(/fill\s*:[^;]+;?/gi, "fill: none !important;");
      }
    }
    return shape;
  }

  const shape: X6Markup = {
    tagName: "ellipse",
    attrs: { cx, cy, rx, ry },
  };
  renderFilledShapeX6(shape, graphicItem, defs);
  return shape;
}

function renderLineX6(graphicItem: ILine): X6Markup {
  let shape: X6Markup;
  if ((graphicItem.points?.length ?? 0) > 2) {
    if (graphicItem.smooth === Smooth.BEZIER) {
      shape = {
        tagName: "path",
        attrs: {
          d: convertSmoothPath(graphicItem.points)
            .map((cmd: (string | number)[]) => cmd.join(" "))
            .join(" "),
        },
      };
    } else {
      shape = {
        tagName: "polyline",
        attrs: { points: graphicItem.points?.map((p: IPoint) => convertPoint(p, [0, 0]) ?? []).join(" ") ?? "" },
      };
    }
  } else {
    const p1 = convertPoint(graphicItem?.points?.[0]);
    const p2 = convertPoint(graphicItem?.points?.[1]);
    shape = {
      tagName: "line",
      attrs: { x1: p1[0], y1: p1[1], x2: p2[0], y2: p2[1] },
    };
  }
  applyLineStyleX6(shape, graphicItem);
  if (!shape.attrs) shape.attrs = {};
  shape.attrs["fill"] = "none";
  return shape;
}

function renderPolygonX6(graphicItem: IPolygon, defs: X6Markup[]): X6Markup {
  let shape: X6Markup;
  if (graphicItem.smooth === Smooth.BEZIER && (graphicItem.points?.length ?? 0) > 2) {
    shape = {
      tagName: "path",
      attrs: {
        d: [...convertSmoothPath(graphicItem.points), ["Z"]].map((cmd: (string | number)[]) => cmd.join(" ")).join(" "),
      },
    };
  } else {
    shape = {
      tagName: "polygon",
      attrs: { points: graphicItem.points?.map((p: IPoint) => convertPoint(p, [0, 0]) ?? []).join(" ") ?? "" },
    };
  }
  renderFilledShapeX6(shape, graphicItem, defs);
  return shape;
}

function renderRectangleX6(graphicItem: IRectangle, defs: X6Markup[]): X6Markup {
  const [x1, y1] = convertPoint(graphicItem.extent?.[0], [0, 0]);
  const [x2, y2] = convertPoint(graphicItem.extent?.[1], [0, 0]);
  const x = Math.min(x1, x2);
  const y = Math.min(y1, y2);
  const width = computeWidth(graphicItem.extent);
  const height = computeHeight(graphicItem.extent);

  const rawRadius = graphicItem.radius ?? (graphicItem as { cornerRadius?: number | undefined }).cornerRadius ?? 0;
  let d: string;

  if (rawRadius > 0) {
    const r = Math.min(rawRadius, width / 2, height / 2);
    d = [
      `M ${x + r} ${y}`,
      `H ${x + width - r}`,
      `A ${r} ${r} 0 0 1 ${x + width} ${y + r}`,
      `V ${y + height - r}`,
      `A ${r} ${r} 0 0 1 ${x + width - r} ${y + height}`,
      `H ${x + r}`,
      `A ${r} ${r} 0 0 1 ${x} ${y + height - r}`,
      `V ${y + r}`,
      `A ${r} ${r} 0 0 1 ${x + r} ${y}`,
      `Z`,
    ].join(" ");
  } else {
    d = `M ${x} ${y} H ${x + width} V ${y + height} H ${x} Z`;
  }

  const shape: X6Markup = { tagName: "path", attrs: { d } };

  renderFilledShapeX6(shape, graphicItem, defs);
  return shape;
}

/**
 * DOM-free text rendering — generates X6Markup directly without using
 * document.createElementNS or @svgdotjs/svg.js (unavailable in Web Worker).
 */
function renderTextX6(
  graphicItem: IText,
  classInstance?: ModelicaClassInstance,
  componentInstance?: ModelicaComponentInstance,
  iconScale?: number,
): X6Markup {
  const [x1, y1] = convertPoint(graphicItem?.extent?.[0], [0, 0]);
  const [x2, y2] = convertPoint(graphicItem?.extent?.[1], [0, 0]);
  const _x = Math.min(x1, x2);
  void _x;
  const _y = Math.min(y1, y2);
  void _y;
  const width = computeWidth(graphicItem.extent);
  const height = computeHeight(graphicItem.extent);

  // Text substitution — matches core svg.ts renderText() with advanced conditional macro evaluation
  const rawText = graphicItem.string ?? graphicItem.textString ?? "";
  let textContent: string;
  if (!rawText.includes("%")) {
    textContent = rawText;
  } else if (rawText === "%name") {
    textContent = componentInstance?.name ?? "";
  } else {
    const nameText = componentInstance?.name ?? "";
    const classText = classInstance?.name ?? "";
    const commentText = componentInstance?.description ?? classInstance?.description ?? "";
    textContent = expandModelicaTextMacros(rawText, nameText, classText, commentText, (expr) =>
      evaluateMacroExpression(expr, classInstance, componentInstance),
    );
  }

  if (!textContent || textContent.trim().length === 0) {
    return { tagName: "g", children: [] };
  }

  // fontSize=0 means "auto-size to fit extent" in Modelica.
  // For external component labels (%name, %period, etc.), OMEdit keeps a readable
  // minimum font size and truncates overflow with "..." rather than shrinking to illegible sizes.
  let fontSize = graphicItem.fontSize ?? 0;
  const isExternalLabel = rawText.includes("%") && (rawText === "%name" || Math.max(Math.abs(y1), Math.abs(y2)) > 100);
  if (fontSize === 0) {
    if (isExternalLabel) {
      const scale = iconScale && iconScale > 0 ? iconScale : 0.1;
      const minIconFontSize = 2.85 / scale;
      fontSize = Math.max(height * 0.72, minIconFontSize);
      const charWidth = fontSize * 0.54;
      if (width > 0 && textContent.length * charWidth > width) {
        const maxChars = Math.max(1, Math.floor(width / charWidth) - 2);
        if (maxChars < textContent.length) {
          textContent = textContent.slice(0, maxChars) + "...";
        }
      }
    } else {
      const charCount = Math.max(textContent.length, 1);
      // Approximate: each character is ~0.6x the font size in width
      // So: charCount * 0.6 * fontSize <= width => fontSize <= width / (charCount * 0.6)
      const maxByWidth = width / (charCount * 0.6);
      const maxByHeight = height;
      fontSize = Math.min(maxByWidth, maxByHeight) * 0.78; // leave clean margin like OMEdit
      fontSize = Math.max(fontSize, 4); // minimum legible size
    }
  }
  const fontName = graphicItem.fontName ?? "sans-serif";
  const textColor = convertColor(graphicItem.lineColor ?? graphicItem.textColor, "rgb(0,0,0)");

  let textAnchor = "middle";
  if (graphicItem.horizontalAlignment === TextAlignment.LEFT) textAnchor = "start";
  else if (graphicItem.horizontalAlignment === TextAlignment.RIGHT) textAnchor = "end";

  const textX =
    graphicItem.horizontalAlignment === TextAlignment.LEFT
      ? x1
      : graphicItem.horizontalAlignment === TextAlignment.RIGHT
        ? x2
        : (x1 + x2) / 2;
  const textY = (y1 + y2) / 2;

  const fontStyle = graphicItem.textStyle?.find((e: TextStyle) => e === TextStyle.ITALIC) ? "italic" : "normal";
  const fontWeight = graphicItem.textStyle?.find((e: TextStyle) => e === TextStyle.BOLD) ? "bold" : "normal";
  const textDecoration = graphicItem.textStyle?.find((e: TextStyle) => e === TextStyle.UNDER_LINE)
    ? "underline"
    : "none";

  return {
    tagName: "g",
    attrs: {
      overflow: "visible",
    },
    children: [
      {
        tagName: "text",
        textContent,
        attrs: {
          style: `dominant-baseline: central; fill: ${textColor}; stroke: none; font-family: ${fontName}; font-size: ${fontSize}px; font-style: ${fontStyle}; font-weight: ${fontWeight}; text-decoration: ${textDecoration}; text-anchor: ${textAnchor}; text-rendering: geometricPrecision;`,
          "text-anchor": textAnchor,
          "dominant-baseline": "central",
          x: textX,
          y: textY,
        },
      },
    ],
  };
}

function collectInheritedCstNodesBottomUp(
  cls: ModelicaClassInstance | null | undefined,
  visiting = new Set<unknown>(),
): unknown[] | null {
  if (!cls || typeof cls !== "object") return null;
  if (visiting.has(cls)) return null;
  visiting.add(cls);

  const nodes: unknown[] = [];
  for (const ext of cls.extendsClassInstances ?? []) {
    const base = ext?.["classInstance"];
    if (!base) {
      visiting.delete(cls);
      return null;
    }
    const baseNodes = collectInheritedCstNodesBottomUp(base, visiting);
    if (!baseNodes) {
      visiting.delete(cls);
      return null;
    }
    nodes.push(...baseNodes);
  }

  visiting.delete(cls);
  const ciNode = cls as
    | { cstNode?: { tree?: unknown; ptr?: number }; abstractSyntaxNode?: { tree?: unknown; ptr?: number } }
    | null
    | undefined;
  const cstNode = ciNode?.cstNode ?? ciNode?.abstractSyntaxNode;
  if (!cstNode || !cstNode.tree || typeof cstNode.ptr !== "number" || cstNode.ptr <= 0) {
    return null;
  }
  nodes.push(cstNode);
  return nodes;
}

export function getClassIconSvg(
  cls: ModelicaClassInstance,
  size = 16,
  includePorts = false,
  componentInstance?: ModelicaComponentInstance,
): string | undefined {
  if (!cls) return undefined;

  const clsObj = cls as {
    fullName?: string;
    compositeName?: string;
    entry?: { fullName?: string; name?: string; resourceId?: string };
  };
  const qualifiedName =
    clsObj.compositeName ??
    clsObj.fullName ??
    clsObj.entry?.fullName ??
    (clsObj.entry?.resourceId ? `${clsObj.entry.resourceId}#${cls.id ?? cls.name}` : null) ??
    (cls.id !== undefined ? `id:${cls.id}` : cls.name);
  const identityKey = !includePorts && !componentInstance && qualifiedName ? `${qualifiedName}:${size}` : null;

  if (identityKey && standaloneIconSvgCache.has(identityKey)) {
    return standaloneIconSvgCache.get(identityKey);
  }

  if (!includePorts && !componentInstance) {
    const cstNodes = collectInheritedCstNodesBottomUp(cls);
    if (cstNodes && cstNodes.length > 0) {
      const wasmSvg = renderInheritedIconSvgWasm(cstNodes, size);
      if (wasmSvg) {
        if (identityKey) {
          standaloneIconSvgCache.set(identityKey, wasmSvg);
        }
        return wasmSvg;
      }
    }
  }

  try {
    const rawMarkup = renderIconX6(cls, componentInstance, includePorts, undefined, false);
    if (!rawMarkup || !hasGraphicElements(rawMarkup)) return undefined;
    const markup = structuredClone(rawMarkup);

    // Patch root SVG for standalone icon use: add xmlns, fixed size, viewBox
    if (markup.attrs) {
      markup.attrs["xmlns"] = "http://www.w3.org/2000/svg";
      markup.attrs["width"] = size * 2;
      markup.attrs["height"] = size * 2;
      delete markup.attrs["style"];

      if (typeof markup.attrs["viewBox"] === "string") {
        const vbRaw = markup.attrs["viewBox"];
        const vbParts = collapseAsciiWhitespace(vbRaw).split(" ");
        if (vbRaw.trim() === vbRaw && vbParts.length === 4 && vbParts.every((p) => isSignedAsciiNumberText(p))) {
          const vx = parseFloat(vbParts[0]!);
          const vy = parseFloat(vbParts[1]!);
          const vw = parseFloat(vbParts[2]!);
          const vh = parseFloat(vbParts[3]!);

          // Pad the viewbox by 2% to ensure Chromium doesn't clip outer stroke bounds
          const padX = vw * 0.02;
          const padY = vh * 0.02;

          markup.attrs["viewBox"] = `0 0 ${vw + padX * 2} ${vh + padY * 2}`;

          const defsIdx = (markup.children ?? []).findIndex((c) => c.tagName === "defs");
          let defsNode;
          if (defsIdx >= 0 && markup.children) {
            defsNode = markup.children.splice(defsIdx, 1)[0];
          }

          markup.children = [
            {
              tagName: "g",
              attrs: { transform: `translate(${-vx + padX}, ${-vy + padY})` },
              children: markup.children,
            },
          ];

          if (defsNode) {
            markup.children.unshift(defsNode);
          }

          // Fix Chromium bug where `vector-effect="non-scaling-stroke"`
          // causes path arcs to distort or render as straight lines when placed inside an <img> or data URI.
          // We remove the vector-effect and manually bake the scaled stroke-width.
          const scale = Math.max(vw / size, vh / size);
          bakeVectorEffect(markup, scale);
        }
      }
    }
    let svgString = x6MarkupToSvg(markup);

    // Ensure all defs IDs are uniquely postfixed for this specific standalone icon rendering
    // to prevent Chromium SVG cache collisions across different image tags
    const uniqueSuffix = "-" + Math.random().toString(36).substring(2, 8);
    svgString = postfixSvgDefRefs(svgString, 'id="', '"', uniqueSuffix);
    svgString = postfixSvgDefRefs(svgString, "url(#", ")", uniqueSuffix);

    if (identityKey) {
      standaloneIconSvgCache.set(identityKey, svgString);
    }

    return svgString;
  } catch {
    // ignore icon rendering errors
  }
  return undefined;
}

/**
 * Renders the Diagram view of a Modelica class as a pure DOM-free SVG string.
 * Safe for headless LSP workers, CLI tools, and servers.
 */
export function renderDiagramSvg(
  classInstance: ModelicaClassInstance,
  precomputedBackground?: X6Markup | null,
): string {
  const bg = precomputedBackground !== undefined ? precomputedBackground : renderDiagramX6(classInstance);
  if (!bg) return "";
  return x6MarkupToSvg(bg);
}
