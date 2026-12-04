// SPDX-License-Identifier: AGPL-3.0-or-later

import type { InteractiveBinding } from "../interactive.js";
import type { X6Markup } from "../polyglot-diagram-builder.js";
import { parseMiniXml, type MiniXmlElement } from "../xml-utils.js";
import { evalPscadCond } from "./cond-eval.js";
import type { PscadComponentLike, X6MarkupAttr } from "./types.js";

export function buildPscadInteractiveBindings(
  cleanDefn: string,
  cmp: PscadComponentLike,
): InteractiveBinding[] | undefined {
  const ld = cleanDefn.toLowerCase();
  if (ld.includes("slider") || ld.includes("dial")) {
    return [
      {
        action: "slider",
        variableName: "Value",
        label: cmp.instanceName || "Slider",
        min: Number(cmp.parameters["Min"] ?? 0),
        max: Number(cmp.parameters["Max"] ?? 100),
        ...(cmp.parameters["Units"] !== undefined ? { unit: String(cmp.parameters["Units"]) } : {}),
      },
    ];
  }
  if (ld.includes("pushbutton")) {
    return [
      {
        action: "momentary",
        variableName: "State",
        label: cmp.instanceName || "Push Button",
        onValue: 1,
        offValue: 0,
      },
    ];
  }
  if (ld.includes("two_state") || ld === "switch") {
    return [
      {
        action: "toggle",
        variableName: "State",
        label: cmp.instanceName || "Switch",
        onValue: 1,
        offValue: 0,
      },
    ];
  }
  if (ld.includes("breaker3") || ld.includes("breaker1")) {
    return [
      {
        action: "toggle",
        variableName: "Status",
        label: `${cmp.instanceName || "Breaker"} Status`,
        onValue: "closed",
        offValue: "open",
      },
    ];
  }
  return undefined;
}

function parsePscadArgbHex(color: string): string | undefined {
  if (!/^#[0-9a-fA-F]{8}$/.test(color)) return undefined;
  const alpha = parseInt(color.slice(1, 3), 16);
  if (alpha === 0) return "none";
  return `#${color.slice(3).toLowerCase()}`;
}

export function normalizeStroke(color?: string): string {
  if (!color || color === "none" || color === "Transparent") {
    return "none";
  }
  const argb = parsePscadArgbHex(color);
  if (argb !== undefined) {
    color = argb;
    if (color === "none") return "none";
  }
  if (color === "Black" || color === "#000000" || color === "0" || color === "ByNode") {
    return "var(--vscode-editor-foreground, #0f172a)";
  }
  if (color === "Silver") {
    return "#94a3b8";
  }
  if (color === "Gray") {
    return "#64748b";
  }
  if (color === "White") {
    return "#ffffff";
  }
  if (color === "Blue" || color === "#0000ff") {
    return "#0284c7";
  }
  if (color === "Green" || color === "#008000" || color === "#00ff00") {
    return "#16a34a";
  }
  if (color === "Red" || color === "#ff0000") {
    return "#ef4444";
  }
  return color;
}

export function normalizeFill(color?: string): string {
  if (!color || color === "none" || color === "Hollow" || color === "Transparent") {
    return "none";
  }
  const argb = parsePscadArgbHex(color);
  if (argb !== undefined) {
    color = argb;
    if (color === "none") return "none";
  }
  if (color === "Black" || color === "#000000" || color === "0" || color === "Solid") {
    return "var(--vscode-editor-foreground, #0f172a)";
  }
  if (color === "Silver" || color === "Gray") {
    return "#e2e8f0";
  }
  if (color === "White") {
    return "#ffffff";
  }
  if (color === "Blue" || color === "#0000ff") {
    return "#0284c7";
  }
  if (color === "Green" || color === "#008000" || color === "#00ff00") {
    return "#16a34a";
  }
  return color;
}

/**
 * Word-wraps PSCAD sticky note text to fit within `maxWidthPx` for SVG `<text>` rendering,
 * preserving explicit paragraph breaks (`\r\n` / `\n`).
 */
export function wrapStickyText(text: string, maxWidthPx: number, fontSize: number, isBold = false): string {
  const normalized = text.replace(/\r\n?/g, "\n");
  let upperCount = 0;
  let letterCount = 0;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z")) {
      letterCount++;
      if (ch >= "A" && ch <= "Z") upperCount++;
    }
  }
  const upperRatio = upperCount / Math.max(1, letterCount);
  const baseFactor = isBold ? 0.66 : 0.58;
  const upperFactor = upperRatio > 0.5 ? 1.15 : 1.0;
  const avgCharWidth = Math.max(4, fontSize * baseFactor * upperFactor);
  const maxChars = Math.max(12, Math.floor(maxWidthPx / avgCharWidth));
  const outLines: string[] = [];

  for (const paragraph of normalized.split("\n")) {
    if (paragraph.trim().length === 0) {
      outLines.push("");
      continue;
    }
    if (paragraph.length <= maxChars) {
      outLines.push(paragraph);
      continue;
    }
    const words = paragraph.split(/\s+/);
    let current = "";
    for (const word of words) {
      if (!word) continue;
      if (!current) {
        current = word;
      } else if (current.length + 1 + word.length <= maxChars) {
        current += ` ${word}`;
      } else {
        outLines.push(current);
        current = word;
      }
    }
    if (current) outLines.push(current);
  }
  return outLines.join("\n");
}

export function parseSvgXmlToMarkup(
  svgXml: string,
  params: Record<string, unknown>,
  cellWidth: number,
  cellHeight: number,
  cellAngle: number = 0,
  isMirrored: boolean = false,
  cleanDefn?: string,
): { markup: X6Markup[]; attrs: Record<string, X6MarkupAttr> } | undefined {
  const centerX = Math.round(cellWidth / 2);
  const centerY = Math.round(cellHeight / 2);

  const lowerMap = new Map<string, unknown>();
  for (const [k, v] of Object.entries(params)) {
    lowerMap.set(k.toLowerCase(), v);
  }

  // Support complex numbers for constc (e.g. Value: "(1.0, 0.0)")
  if (lowerMap.has("value") && typeof lowerMap.get("value") === "string") {
    const valStr = String(lowerMap.get("value"));
    const m = /\(\s*([^,\s]+)\s*,\s*([^)\s]+)\s*\)/.exec(valStr);
    if (m) {
      if (!lowerMap.has("rvalue")) lowerMap.set("rvalue", m[1]);
      if (!lowerMap.has("ivalue")) lowerMap.set("ivalue", m[2]);
    }
  }

  if (cleanDefn === "newpi") {
    const viewVal = lowerMap.get("view");
    if (viewVal === 3 || viewVal === "3" || Number(viewVal) > 2) {
      // PSCAD newpi SVG only implements View 0, 1, 2; fallback to single line view 1
      lowerMap.set("view", 1);
    }
  }

  const markup: X6Markup[] = [];
  const attrs: Record<string, X6MarkupAttr> = {};
  let elemCounter = 1;
  let isCondActive = true;

  // Support cond, rect, line, circle, ellipse, text, path, polygon, and PSCAD v5 <Gfx classid="Graphics.*">
  const xmlTree = parseMiniXml(`<root>${svgXml}</root>`);
  if (!xmlTree) return undefined;

  function processElement(elem: MiniXmlElement) {
    let tagName = elem.tag.toLowerCase();
    let bodyText = elem.text ?? "";

    if (tagName === "cond") {
      const condExpr = bodyText.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
      isCondActive = evalPscadCond(condExpr, lowerMap);
      return;
    }

    if (!isCondActive) {
      return;
    }

    const selector = `svgEl_${elemCounter++}`;

    const attrMap = new Map<string, string>();
    for (const [k, v] of Object.entries(elem.attrs)) {
      attrMap.set(k.toLowerCase(), v as string);
    }
    if (tagName === "gfx") {
      const vertices: { x: number; y: number }[] = [];
      const readGfxChildren = (children: MiniXmlElement[]) => {
        for (const pNode of children) {
          const pt = pNode.tag.toLowerCase();
          if (pt === "param") {
            const pName = pNode.attrs["name"] || pNode.attrs["Name"];
            const pVal = pNode.attrs["value"] ?? pNode.attrs["Value"] ?? pNode.text ?? "";
            if (pName) {
              attrMap.set(pName.toLowerCase(), pVal);
            }
          } else if (pt === "paramlist") {
            readGfxChildren(pNode.children);
          } else if (pt === "vertex") {
            const vx = parseFloat(pNode.attrs["x"] ?? pNode.attrs["X"] ?? "0");
            const vy = parseFloat(pNode.attrs["y"] ?? pNode.attrs["Y"] ?? "0");
            if (Number.isFinite(vx) && Number.isFinite(vy)) {
              vertices.push({ x: vx, y: vy });
            }
          }
        }
      };
      readGfxChildren(elem.children);

      const condParam = attrMap.get("cond");
      if (condParam && !evalPscadCond(condParam, lowerMap)) {
        return;
      }

      const gfxColor = attrMap.get("color");
      if (gfxColor && !attrMap.has("stroke")) {
        attrMap.set("stroke", gfxColor);
      }

      const clsId = (attrMap.get("classid") ?? "").toLowerCase();
      if (clsId.includes("rectangle")) {
        tagName = "rect";
        if (!attrMap.has("width") && attrMap.has("w")) attrMap.set("width", attrMap.get("w")!);
        if (!attrMap.has("height") && attrMap.has("h")) attrMap.set("height", attrMap.get("h")!);
        const fillStyle = attrMap.get("fill_style")?.toLowerCase();
        if (fillStyle === "1" || fillStyle === "solid") {
          attrMap.set("fill-style", "solid");
          if (attrMap.has("fill_fg") && !attrMap.has("fill-fg")) {
            attrMap.set("fill-fg", attrMap.get("fill_fg")!);
          }
        }
      } else if (clsId.includes("line")) {
        const gx = parseFloat(attrMap.get("x1") ?? attrMap.get("x") ?? "0");
        const gy = parseFloat(attrMap.get("y1") ?? attrMap.get("y") ?? "0");
        if (vertices.length === 2) {
          tagName = "line";
          attrMap.set("x1", String(gx + vertices[0]!.x));
          attrMap.set("y1", String(gy + vertices[0]!.y));
          attrMap.set("x2", String(gx + vertices[1]!.x));
          attrMap.set("y2", String(gy + vertices[1]!.y));
        } else if (vertices.length > 2) {
          tagName = "polyline";
          attrMap.set("points", vertices.map((v) => `${gx + v.x},${gy + v.y}`).join(" "));
          attrMap.set("fill", "none");
        } else {
          tagName = "line";
          const gx2 = attrMap.get("x2") ?? (attrMap.has("w") ? String(gx + parseFloat(attrMap.get("w")!)) : String(gx));
          const gy2 = attrMap.get("y2") ?? (attrMap.has("h") ? String(gy + parseFloat(attrMap.get("h")!)) : String(gy));
          attrMap.set("x1", String(gx));
          attrMap.set("y1", String(gy));
          attrMap.set("x2", gx2);
          attrMap.set("y2", gy2);
        }
      } else if (clsId.includes("ellipse") || clsId.includes("circle")) {
        tagName = "ellipse";
        if (!attrMap.has("cx") && attrMap.has("x")) attrMap.set("cx", attrMap.get("x")!);
        if (!attrMap.has("cy") && attrMap.has("y")) attrMap.set("cy", attrMap.get("y")!);
        if (!attrMap.has("rx") && attrMap.has("w"))
          attrMap.set("rx", String(Math.abs(parseFloat(attrMap.get("w")!)) / 2));
        if (!attrMap.has("ry") && attrMap.has("h"))
          attrMap.set("ry", String(Math.abs(parseFloat(attrMap.get("h")!)) / 2));
      } else if (clsId.includes("text")) {
        tagName = "text";
        bodyText = attrMap.get("text") ?? attrMap.get("value") ?? "";
        if (gfxColor && !attrMap.has("fill")) {
          attrMap.set("fill", gfxColor);
        }
        const anchorParam = attrMap.get("anchor");
        if (anchorParam === "0") attrMap.set("text-anchor", "start");
        else if (anchorParam === "1") attrMap.set("text-anchor", "middle");
        else if (anchorParam === "2") attrMap.set("text-anchor", "end");
        const fullFont = attrMap.get("full_font");
        if (fullFont && !attrMap.has("font-size")) {
          const worldMatch = /([0-9]+(?:\.[0-9]+)?)\s*world/i.exec(fullFont);
          const ptMatch = /([0-9]+(?:\.[0-9]+)?)\s*pt/i.exec(fullFont);
          if (worldMatch) {
            const sz = Math.max(6.5, Math.min(13, parseFloat(worldMatch[1]!) * 0.78));
            attrMap.set("font-size", String(Math.round(sz * 10) / 10));
          } else if (ptMatch) {
            const sz = Math.max(6.5, Math.min(13, parseFloat(ptMatch[1]!) * 1.45));
            attrMap.set("font-size", String(Math.round(sz * 10) / 10));
          }
        }
      }
    }
    const getAttr = (name: string): string | undefined => attrMap.get(name.toLowerCase());

    if (tagName === "rect") {
      let rxVal = parseFloat(getAttr("x") || "0") + centerX;
      const ryVal = parseFloat(getAttr("y") || "0") + centerY;
      const rwVal = parseFloat(getAttr("width") || "0");
      const rhVal = parseFloat(getAttr("height") || "0");
      if (rwVal <= 0 || rhVal <= 0) return;
      if (isMirrored) {
        rxVal = cellWidth - (rxVal + rwVal);
      }
      const stroke = normalizeStroke(getAttr("stroke"));
      const fillStyle = getAttr("fill-style")?.toLowerCase();
      const fill = fillStyle === "solid" ? normalizeFill(getAttr("fill-fg") || stroke) : "none";
      const sw = parseFloat(getAttr("stroke-width") || "1.5");

      markup.push({ tagName: "rect", selector });
      attrs[selector] = {
        x: rxVal,
        y: ryVal,
        width: rwVal,
        height: rhVal,
        stroke,
        strokeWidth: sw > 0.5 ? sw : 1.5,
        fill,
        rx: rwVal <= 10 || rhVal <= 10 ? 0 : 2,
        ry: rwVal <= 10 || rhVal <= 10 ? 0 : 2,
      };
    } else if (tagName === "line") {
      let x1 = parseFloat(getAttr("x1") || "0") + centerX;
      const y1 = parseFloat(getAttr("y1") || "0") + centerY;
      let x2 = parseFloat(getAttr("x2") || "0") + centerX;
      const y2 = parseFloat(getAttr("y2") || "0") + centerY;
      if (isMirrored) {
        x1 = cellWidth - x1;
        x2 = cellWidth - x2;
      }
      let stroke = normalizeStroke(getAttr("stroke"));
      if (cleanDefn?.toLowerCase() === "sequencer_fault" && (y1 >= 30 || y2 >= 30)) {
        stroke = "#ef4444";
      }
      const sw = parseFloat(getAttr("stroke-width") || "1.5");
      const sda = getAttr("stroke-dasharray");

      markup.push({ tagName: "line", selector });
      attrs[selector] = {
        x1,
        y1,
        x2,
        y2,
        stroke,
        strokeWidth: sw > 0.5 ? sw : 1.5,
        strokeDasharray: sda && sda !== "none" ? sda : undefined,
      };
    } else if (tagName === "circle") {
      let cx = parseFloat(getAttr("cx") || getAttr("x") || "0") + centerX;
      const cy = parseFloat(getAttr("cy") || getAttr("y") || "0") + centerY;
      if (isMirrored) {
        cx = cellWidth - cx;
      }
      const r = parseFloat(getAttr("r") || "5");
      const stroke = normalizeStroke(getAttr("stroke"));
      const fill = normalizeFill(getAttr("fill"));

      markup.push({ tagName: "circle", selector });
      attrs[selector] = {
        cx,
        cy,
        r,
        stroke,
        strokeWidth: 1.5,
        fill,
      };
    } else if (tagName === "ellipse") {
      let cx = parseFloat(getAttr("cx") || "0") + centerX;
      const cy = parseFloat(getAttr("cy") || "0") + centerY;
      if (isMirrored) {
        cx = cellWidth - cx;
      }
      const rx = parseFloat(getAttr("rx") || "5");
      const ry = parseFloat(getAttr("ry") || "5");
      const stroke = normalizeStroke(getAttr("stroke"));
      const fillStyle = getAttr("fill-style")?.toLowerCase();
      const fill = fillStyle === "solid" ? normalizeFill(getAttr("fill-fg") || stroke) : "none";
      const sw = parseFloat(getAttr("stroke-width") || "1.5");

      markup.push({ tagName: "ellipse", selector });
      attrs[selector] = {
        cx,
        cy,
        rx,
        ry,
        stroke,
        strokeWidth: sw > 0.5 ? sw : 1.5,
        fill,
      };
    } else if (tagName === "path") {
      const d = getAttr("d");
      if (!d) return;
      const stroke = normalizeStroke(getAttr("stroke"));
      const fillStyle = getAttr("fill-style")?.toLowerCase();
      const fill = fillStyle === "solid" ? normalizeFill(getAttr("fill-fg") || stroke) : "none";
      const sw = parseFloat(getAttr("stroke-width") || "1.5");
      const transform = isMirrored
        ? `translate(${centerX}, ${centerY}) scale(-1, 1)`
        : `translate(${centerX}, ${centerY})`;

      markup.push({ tagName: "path", selector });
      attrs[selector] = {
        d,
        transform,
        stroke,
        strokeWidth: sw > 0.5 ? sw : 1.5,
        fill,
      };
    } else if (tagName === "text") {
      let tx = parseFloat(getAttr("x") || "0") + centerX;
      const ty = parseFloat(getAttr("y") || "0") + centerY;
      let anchor = getAttr("text-anchor")?.toLowerCase() || "middle";
      if (isMirrored) {
        tx = cellWidth - tx;
        if (anchor === "start") anchor = "end";
        else if (anchor === "end") anchor = "start";
      }
      let rawText = bodyText.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").trim();
      // If $End is unset, $Index to $End simplifies to $Index
      if (!lowerMap.has("end") || !lowerMap.get("end")) {
        rawText = rawText.replace(/\$Index\s+to\s+\$End/gi, "$Index");
      }
      const textVal = rawText
        .replace(/%([A-Za-z0-9_]+)/g, (_: string, p: string) => {
          const val = lowerMap.get(p.toLowerCase());
          return val !== undefined ? String(val) : "";
        })
        .replace(/\$([A-Za-z0-9_]+)/g, (_: string, p: string) => {
          const val = lowerMap.get(p.toLowerCase());
          if (val !== undefined && cleanDefn?.toLowerCase() === "const" && p.toLowerCase() === "value") {
            const numVal = parseFloat(String(val));
            if (!isNaN(numVal) && !String(val).includes(".")) {
              return `${val}.0`;
            }
          }
          return val !== undefined ? String(val) : "";
        })
        .replace(/,\s*j\s*$/g, "")
        .trim();
      if (!textVal) return;
      const stroke = normalizeStroke(getAttr("fill") || getAttr("stroke"));
      const fsAttr = getAttr("font-size")?.toLowerCase();
      const parsedFs = fsAttr ? parseFloat(fsAttr) : NaN;
      const fs =
        fsAttr === "small"
          ? 8.5
          : fsAttr === "large"
            ? 10.5
            : Number.isFinite(parsedFs) && parsedFs > 0
              ? parsedFs
              : 8.5;
      const isBold = getAttr("font-weight") === "bold" || getAttr("font-style") === "bold";

      markup.push({ tagName: "text", selector });
      attrs[selector] = {
        x: tx,
        y: ty,
        text: textVal,
        fill: stroke,
        fontSize: fs,
        fontFamily: "system-ui, -apple-system, sans-serif",
        fontWeight: isBold ? "bold" : "normal",
        textAnchor: anchor,
        ...(cellAngle !== 0 ? { transform: `rotate(${-cellAngle}, ${tx}, ${ty})` } : {}),
      };
    } else if (tagName === "polygon" || tagName === "polyline") {
      const pointsStr = getAttr("points") || "";
      const points = pointsStr
        .trim()
        .split(/\s+/)
        .map((pair) => {
          const [px, py] = pair.split(",").map(Number);
          const finalX = isMirrored ? cellWidth - ((px || 0) + centerX) : (px || 0) + centerX;
          return `${finalX},${(py || 0) + centerY}`;
        })
        .join(" ");
      const stroke = normalizeStroke(getAttr("stroke"));
      const fill = tagName === "polyline" ? "none" : normalizeFill(getAttr("fill"));

      markup.push({ tagName, selector });
      attrs[selector] = {
        points,
        stroke,
        strokeWidth: 1.5,
        fill,
      };
    }
  }

  function walk(nodes: MiniXmlElement[]) {
    for (const elem of nodes) {
      const tag = elem.tag.toLowerCase();
      if (tag === "svg" || tag === "g" || tag === "group" || tag === "graphics") {
        walk(elem.children);
      } else {
        processElement(elem);
      }
    }
  }

  walk(xmlTree.children);

  return markup.length > 0 ? { markup, attrs } : undefined;
}

/**
 * Horizontally mirrors an array of built-in X6 SVG markup items about `width / 2`
 * while keeping text content forward-readable.
 */
export function mirrorBuiltinMarkupHoriz(markup: X6Markup[], width: number): X6Markup[] {
  return markup.map((item) => {
    const a = item.attrs ? { ...item.attrs } : undefined;
    if (!a) return item;
    const tag = item.tagName.toLowerCase();
    if (tag === "line") {
      if (typeof a["x1"] === "number") a["x1"] = width - a["x1"];
      if (typeof a["x2"] === "number") a["x2"] = width - a["x2"];
    } else if (tag === "circle" || tag === "ellipse") {
      if (typeof a["cx"] === "number") a["cx"] = width - a["cx"];
    } else if (tag === "rect") {
      if (a["refWidth"] === undefined && typeof a["x"] === "number" && typeof a["width"] === "number") {
        a["x"] = width - a["x"] - a["width"];
      }
    } else if (tag === "polygon" || tag === "polyline") {
      if (typeof a["points"] === "string") {
        a["points"] = a["points"]
          .trim()
          .split(/\s+/)
          .map((pair) => {
            const [px, py] = pair.split(",").map(Number);
            if (!Number.isFinite(px) || !Number.isFinite(py)) return pair;
            return `${width - px!},${py!}`;
          })
          .join(" ");
      }
    } else if (tag === "path") {
      const prevTf = typeof a["transform"] === "string" ? a["transform"] : "";
      a["transform"] = prevTf ? `translate(${width}, 0) scale(-1, 1) ${prevTf}` : `translate(${width}, 0) scale(-1, 1)`;
    } else if (tag === "text") {
      if (typeof a["x"] === "number") a["x"] = width - a["x"];
      if (typeof a["refX"] === "number") {
        a["refX"] = a["refX"] <= 1 ? 1 - a["refX"] : width - a["refX"];
      }
      if (a["textAnchor"] === "start") a["textAnchor"] = "end";
      else if (a["textAnchor"] === "end") a["textAnchor"] = "start";
    }
    return { ...item, attrs: a };
  });
}
