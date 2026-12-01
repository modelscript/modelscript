// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DiagramEdgeMarker, X6Markup } from "@modelscript/diagram/protocol";
import { isAsciiWhitespaceCode } from "../../flattener/expressions/index.js";
import { computeHeight, computeUprightTextCounterRotation, computeWidth, convertColor, convertPoint } from "../svg.js";
import type { IColor, ICoordinateSystem, IFilledShape, ILine } from "../types.js";
import { stripTransformStyleDecls } from "./shared.js";

let defsCounter = 0;
const defsIdMap = new WeakMap<X6Markup[], number>();
const defsIdSetMap = new WeakMap<X6Markup[], Set<string | number>>();

function getStableId(prefix: string, params: unknown, defs: X6Markup[]): string {
  const str = JSON.stringify(params);
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash |= 0;
  }

  let defsId = defsIdMap.get(defs);
  if (!defsId) {
    defsId = ++defsCounter;
    defsIdMap.set(defs, defsId);
  }

  return `${prefix}-${Math.abs(hash).toString(36)}-${defsId}`;
}

function addDefIfMissing(defs: X6Markup[], def: X6Markup) {
  const id = def.attrs?.["id"];
  if (!id) {
    defs.push(def);
    return;
  }
  let idSet = defsIdSetMap.get(defs);
  if (!idSet) {
    idSet = new Set(defs.map((d) => d.attrs?.["id"]).filter((v): v is string | number => v !== undefined && v !== ""));
    defsIdSetMap.set(defs, idSet);
  }
  if (!idSet.has(id)) {
    idSet.add(id);
    defs.push(def);
  }
}

function createLinePatternX6(defs: X6Markup[], rotation: number, lineColor?: IColor, fillColor?: IColor): string {
  const id = getStableId("pattern-line", { rotation, lineColor, fillColor }, defs);
  const children: X6Markup[] = [];
  if (fillColor) children.push({ tagName: "rect", attrs: { width: 4, height: 4, fill: convertColor(fillColor) } });
  children.push({
    tagName: "line",
    attrs: { x1: 0, y1: 2, x2: 4, y2: 2, stroke: convertColor(lineColor), "stroke-width": 0.5 },
  });
  addDefIfMissing(defs, {
    tagName: "pattern",
    attrs: {
      id,
      x: 0,
      y: 0,
      width: 4,
      height: 4,
      patternUnits: "userSpaceOnUse",
      patternTransform: `rotate(${rotation})`,
    },
    children,
  });
  return `url(#${id})`;
}

function createCrossPatternX6(defs: X6Markup[], rotation: number, lineColor?: IColor, fillColor?: IColor): string {
  const id = getStableId("pattern-cross", { rotation, lineColor, fillColor }, defs);
  const children: X6Markup[] = [];
  if (fillColor) children.push({ tagName: "rect", attrs: { width: 4, height: 4, fill: convertColor(fillColor) } });
  children.push({
    tagName: "line",
    attrs: { x1: 0, y1: 2, x2: 4, y2: 2, stroke: convertColor(lineColor), "stroke-width": 0.5 },
  });
  children.push({
    tagName: "line",
    attrs: { x1: 2, y1: 0, x2: 2, y2: 4, stroke: convertColor(lineColor), "stroke-width": 0.5 },
  });
  addDefIfMissing(defs, {
    tagName: "pattern",
    attrs: {
      id,
      x: 0,
      y: 0,
      width: 4,
      height: 4,
      patternUnits: "userSpaceOnUse",
      patternTransform: `rotate(${rotation})`,
    },
    children,
  });
  return `url(#${id})`;
}

function createLinearGradientX6(
  defs: X6Markup[],
  direction: "horizontal" | "vertical",
  lineColor?: IColor,
  fillColor?: IColor,
): string {
  const id = getStableId("gradient-linear", { direction, lineColor, fillColor }, defs);
  const c = convertColor(fillColor, "rgb(255,255,255)");
  const h = convertColor(lineColor, "rgb(0,0,0)");
  addDefIfMissing(defs, {
    tagName: "linearGradient",
    attrs: { id, x1: 0, y1: 0, x2: direction === "horizontal" ? 1 : 0, y2: direction === "vertical" ? 1 : 0 },
    children: [
      { tagName: "stop", attrs: { offset: "0%", "stop-color": h } },
      { tagName: "stop", attrs: { offset: "50%", "stop-color": c } },
      { tagName: "stop", attrs: { offset: "100%", "stop-color": h } },
    ],
  });
  return `url(#${id})`;
}

function createRadialGradientX6(defs: X6Markup[], lineColor?: IColor, fillColor?: IColor): string {
  const id = getStableId("gradient-radial", { lineColor, fillColor }, defs);
  const c = convertColor(fillColor, "rgb(255,255,255)");
  const h = convertColor(lineColor, "rgb(0,0,0)");
  addDefIfMissing(defs, {
    tagName: "radialGradient",
    attrs: { id, cx: "30%", cy: "30%", r: "70%" },
    children: [
      { tagName: "stop", attrs: { offset: "0%", "stop-color": c } },
      { tagName: "stop", attrs: { offset: "100%", "stop-color": h } },
    ],
  });
  return `url(#${id})`;
}

// ── Shape styling helpers (matching editor's x6.ts) ──

export function renderFilledShapeX6(shape: X6Markup, filledShape: IFilledShape, defs: X6Markup[]): void {
  applyFillX6(shape, filledShape, defs);
  applyLineStyleX6(shape, filledShape);
}

export function applyCoordinateSystemX6(
  markup: X6Markup,
  coordinateSystem?: ICoordinateSystem,
  isRoot = true,
): void {
  const [x1, y1] = convertPoint(coordinateSystem?.extent?.[0], [-100, -100]);
  const [x2, y2] = convertPoint(coordinateSystem?.extent?.[1], [100, 100]);
  const x = Math.min(x1, x2);
  const y = Math.min(y1, y2);
  const width = computeWidth(coordinateSystem?.extent);
  const height = computeHeight(coordinateSystem?.extent);
  if (!markup.attrs) markup.attrs = {};
  markup.attrs["viewBox"] = `${x} ${y} ${width} ${height}`;
  markup.attrs["preserveAspectRatio"] = "none";
  markup.attrs["overflow"] = "visible";
  if (!isRoot) {
    markup.attrs["x"] = x;
    markup.attrs["y"] = y;
    markup.attrs["width"] = width;
    markup.attrs["height"] = height;
  }
}

export function applyFillX6(shape: X6Markup, filledShape: IFilledShape, defs: X6Markup[]) {
  if (!shape.attrs) shape.attrs = {};
  const rawPattern = filledShape.fillPattern;
  let pattern = "none";
  if (typeof rawPattern === "string") {
    pattern = rawPattern.toLowerCase();
  } else if (typeof rawPattern === "number") {
    const enumMap = [
      "none",
      "solid",
      "horizontal",
      "vertical",
      "cross",
      "forward",
      "backward",
      "crossdiag",
      "horizontalcylinder",
      "verticalcylinder",
      "sphere",
    ];
    pattern = enumMap[rawPattern] ?? "none";
  }
  let fillValue;

  switch (pattern) {
    case "solid":
      fillValue = convertColor(filledShape.fillColor, convertColor(filledShape.lineColor, "rgb(0,0,0)"));
      break;
    case "horizontal":
      fillValue = createLinePatternX6(defs, 0, filledShape.lineColor, filledShape.fillColor);
      break;
    case "vertical":
      fillValue = createLinePatternX6(defs, 90, filledShape.lineColor, filledShape.fillColor);
      break;
    case "cross":
      fillValue = createCrossPatternX6(defs, 0, filledShape.lineColor, filledShape.fillColor);
      break;
    case "forward":
      fillValue = createLinePatternX6(defs, -45, filledShape.lineColor, filledShape.fillColor);
      break;
    case "backward":
      fillValue = createLinePatternX6(defs, 45, filledShape.lineColor, filledShape.fillColor);
      break;
    case "crossdiag":
      fillValue = createCrossPatternX6(defs, 45, filledShape.lineColor, filledShape.fillColor);
      break;
    case "horizontalcylinder":
      fillValue = createLinearGradientX6(defs, "vertical", filledShape.lineColor, filledShape.fillColor);
      break;
    case "verticalcylinder":
      fillValue = createLinearGradientX6(defs, "horizontal", filledShape.lineColor, filledShape.fillColor);
      break;
    case "sphere":
      fillValue = createRadialGradientX6(defs, filledShape.lineColor, filledShape.fillColor);
      break;
    default:
      fillValue = "none";
  }

  shape.attrs["fill"] = fillValue;
  if (!shape.attrs["style"]) shape.attrs["style"] = "";
  shape.attrs["style"] = (shape.attrs["style"] as string) + `; fill: ${fillValue} !important;`;
}

export function applyLineStyleX6(shape: X6Markup, graphicItem: IFilledShape | ILine): void {
  if (!shape.attrs) shape.attrs = {};
  let color, thickness, pattern;

  if (graphicItem["@type"] === "Line") {
    const line = graphicItem as ILine;
    color = line.color;
    thickness = line.thickness;
    pattern = line.pattern;
  } else {
    const filled = graphicItem as IFilledShape;
    color = filled.lineColor;
    thickness = filled.lineThickness;
    pattern = filled.pattern;
  }

  const strokeColor = convertColor(color, "rgb(0,0,0)");
  const rawThickness = thickness ?? 0.25;
  const strokeWidth =
    rawThickness <= 0.25
      ? graphicItem["@type"] === "Line"
        ? 1.0
        : 0.85
      : Math.min(3.5, Math.round((0.85 + (rawThickness - 0.25) * 0.35) * 100) / 100);
  const rawLinePattern = pattern;
  let linePattern = "solid";
  if (typeof rawLinePattern === "string") {
    linePattern = rawLinePattern.toLowerCase();
  } else if (typeof rawLinePattern === "number") {
    const enumMap = ["none", "solid", "dash", "dot", "dashdot", "dashdotdot"];
    linePattern = enumMap[rawLinePattern] ?? "solid";
  }

  let strokeDasharray = "none";
  switch (linePattern) {
    case "dash":
      strokeDasharray = "4, 2";
      break;
    case "dot":
      strokeDasharray = "1, 2";
      break;
    case "dashdot":
      strokeDasharray = "4, 2, 1, 2";
      break;
    case "dashdotdot":
      strokeDasharray = "4, 2, 1, 2, 1, 2";
      break;
    case "none":
      shape.attrs["stroke"] = "none";
      if (!shape.attrs["style"]) shape.attrs["style"] = "";
      shape.attrs["style"] = (shape.attrs["style"] as string) + "; stroke: none !important;";
      return;
  }

  shape.attrs["stroke"] = strokeColor;
  shape.attrs["stroke-width"] = strokeWidth;
  if (strokeDasharray !== "none") shape.attrs["stroke-dasharray"] = strokeDasharray;
  if (!shape.attrs["style"]) shape.attrs["style"] = "";
  shape.attrs["style"] =
    (shape.attrs["style"] as string) +
    `; stroke: ${strokeColor} !important; stroke-width: ${strokeWidth}px !important; stroke-dasharray: ${strokeDasharray} !important;`;
  shape.attrs["vector-effect"] = "non-scaling-stroke";
}

export function unflipText(node: X6Markup, sx: number, sy: number): void {
  if (!node?.children) return;
  for (const child of node.children) {
    if (child.tagName === "text") {
      if (!child.attrs) child.attrs = {};
      const textX = Number(child.attrs["x"] ?? 0);
      const textY = Number(child.attrs["y"] ?? 0);
      const existingTransform = (child.attrs["transform"] as string) || "";
      const scaleTransform = `translate(${textX} ${textY}) scale(${sx} ${sy}) translate(${-textX} ${-textY})`;
      child.attrs["transform"] = existingTransform ? `${existingTransform} ${scaleTransform}` : scaleTransform;
      if (child.attrs["style"] && typeof child.attrs["style"] === "string") {
        child.attrs["style"] = stripTransformStyleDecls(child.attrs["style"], "scale");
      }
    }
    unflipText(child, sx, sy);
  }
}

export function unrotateText(
  node: X6Markup,
  rotateAngle: number,
  hasOddFlip = false,
  inheritedItemRot = 0,
): void {
  if (!node?.children) return;
  for (const child of node.children) {
    let nextItemRot = inheritedItemRot;
    const tf = child.attrs?.["transform"];
    if (typeof tf === "string" && child.tagName !== "text") {
      const rotMatch = /rotate\(\s*([-+]?\d*\.?\d+(?:[eE][-+]?\d+)?)/.exec(tf);
      if (rotMatch) {
        const parsed = Number(rotMatch[1]);
        if (Number.isFinite(parsed)) nextItemRot += parsed;
      }
    }
    if (child.tagName === "text") {
      if (!child.attrs) child.attrs = {};
      const effectiveItemRot = hasOddFlip ? -nextItemRot : nextItemRot;
      const counterRot = computeUprightTextCounterRotation(rotateAngle + effectiveItemRot);
      if (counterRot !== 0) {
        const textX = Number(child.attrs["x"] ?? 0);
        const textY = Number(child.attrs["y"] ?? 0);
        const existingTransform = (child.attrs["transform"] as string) || "";
        const rotTransform = `rotate(${counterRot} ${textX} ${textY})`;
        child.attrs["transform"] = existingTransform ? `${existingTransform} ${rotTransform}` : rotTransform;
      }
      if (child.attrs["style"] && typeof child.attrs["style"] === "string") {
        child.attrs["style"] = stripTransformStyleDecls(child.attrs["style"], "rotate");
      }
    }
    unrotateText(child, rotateAngle, hasOddFlip, nextItemRot);
  }
}

export function buildMarker(
  arrow: string | null | undefined,
  strokeColor: string,
  strokeWidth: number,
): DiagramEdgeMarker {
  if (!arrow) return null;
  const normalized = arrow.toLowerCase();
  switch (normalized) {
    case "filled":
      return {
        tagName: "path",
        d: "M 0 0 L 10 5 L 0 10 Z",
        "stroke-width": strokeWidth,
        fill: strokeColor,
        stroke: strokeColor,
        refX: 10,
        refY: 5,
        markerUnits: "userSpaceOnUse",
      };
    case "half":
      return {
        tagName: "path",
        d: "M 0 0 L 10 5",
        "stroke-width": strokeWidth,
        fill: "none",
        stroke: strokeColor,
        refX: 10,
        refY: 5,
        markerUnits: "userSpaceOnUse",
      };
    case "open":
      return {
        tagName: "path",
        d: "M 0 0 L 10 5 L 0 10",
        "stroke-width": strokeWidth,
        fill: "none",
        stroke: strokeColor,
        refX: 10,
        refY: 5,
        markerUnits: "userSpaceOnUse",
      };
    default:
      return null;
  }
}

export function x6MarkupToSvg(markup: X6Markup): string {
  const attrs = markup.attrs
    ? Object.entries(markup.attrs)
        .filter(([, v]) => v !== undefined)
        .map(([k, v]) => `${k}="${String(v).replaceAll('"', "&quot;")}"`)
        .join(" ")
    : "";
  const open = attrs ? `<${markup.tagName} ${attrs}` : `<${markup.tagName}`;
  const childrenStr = Array.isArray(markup.children)
    ? markup.children.map(x6MarkupToSvg).join("")
    : typeof markup.children === "string"
      ? markup.children
      : "";
  const text = markup.textContent ?? "";
  if (!childrenStr && !text) return `${open}/>`;
  return `${open}>${text}${childrenStr}</${markup.tagName}>`;
}

export function hasGraphicElements(node: X6Markup): boolean {
  const shapeTags = new Set(["rect", "ellipse", "circle", "polygon", "polyline", "path", "line", "image", "text"]);
  if (shapeTags.has(node.tagName)) return true;
  return Array.isArray(node.children) ? node.children.some(hasGraphicElements) : false;
}

function findStrokeWidthPxSpan(
  style: string,
  requireImportant: boolean,
): { start: number; end: number; numStr: string } | null {
  const key = "stroke-width:";
  let from = 0;
  while (from <= style.length - key.length) {
    const start = style.indexOf(key, from);
    if (start < 0) return null;
    let i = start + key.length;
    while (i < style.length && isAsciiWhitespaceCode(style.charCodeAt(i))) i++;
    const numStart = i;
    while (i < style.length && ((style.charCodeAt(i) >= 48 && style.charCodeAt(i) <= 57) || style[i] === ".")) i++;
    const numStr = style.slice(numStart, i);
    if (numStr.length > 0 && style.startsWith("px", i)) {
      const end = i + 2;
      if (!requireImportant) return { start, end, numStr };
      let j = end;
      while (j < style.length && isAsciiWhitespaceCode(style.charCodeAt(j))) j++;
      if (style.startsWith("!important", j)) {
        j += "!important".length;
        if (style[j] === ";") j++;
        return { start, end: j, numStr };
      }
    }
    from = start + key.length;
  }
  return null;
}

export function bakeVectorEffect(markup: X6Markup, scale: number): void {
  if (markup.attrs) {
    if (markup.attrs["vector-effect"] === "non-scaling-stroke") {
      delete markup.attrs["vector-effect"];

      let sw = 1;
      if (markup.attrs["stroke-width"] !== undefined) {
        sw = parseFloat(String(markup.attrs["stroke-width"]));
      } else if (typeof markup.attrs["style"] === "string") {
        const span = findStrokeWidthPxSpan(markup.attrs["style"], false);
        if (span) sw = parseFloat(span.numStr);
      }

      const newSw = sw * scale;
      markup.attrs["stroke-width"] = newSw;

      if (typeof markup.attrs["style"] === "string") {
        const span = findStrokeWidthPxSpan(markup.attrs["style"], true);
        if (span) {
          markup.attrs["style"] =
            markup.attrs["style"].slice(0, span.start) +
            `stroke-width: ${newSw}px !important;` +
            markup.attrs["style"].slice(span.end);
        }
      }
    }

    // Clean up style if it's empty
    if (markup.attrs["style"] === "") {
      delete markup.attrs["style"];
    }
  }

  if (Array.isArray(markup.children)) {
    for (const child of markup.children) {
      bakeVectorEffect(child, scale);
    }
  }
}
