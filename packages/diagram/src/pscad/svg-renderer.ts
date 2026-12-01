// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildPscadDiagram } from "./diagram-builder.js";
import type { PscadProjectLike, PscadViewportOptions, X6CellData, X6MarkupAttr } from "./types.js";

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function resolveVar(val?: string, isDark = false): string | undefined {
  if (!val) return undefined;
  if (typeof val !== "string") return val;
  if (val.startsWith("var(")) {
    const m = /var\([^,]+,\s*([^)]+)\)/.exec(val);
    const fallback = m?.[1]?.trim();
    if (val.includes("editorWidget-background") || val.includes("button-secondaryBackground")) {
      return isDark ? "#1e293b" : (fallback ?? "#e0e0e0");
    }
    if (val.includes("foreground") || val.includes("Foreground")) {
      return isDark ? "#f8fafc" : (fallback ?? "#0f172a");
    }
    if (val.includes("border") || val.includes("Border")) {
      return isDark ? "#475569" : (fallback ?? "#cbd5e1");
    }
    if (val.includes("background") || val.includes("Background")) {
      return isDark ? "#0f172a" : (fallback ?? "#ffffff");
    }
    if (fallback) return fallback;
    return isDark ? "#f8fafc" : "#0f172a";
  }
  return val;
}

/**
 * Generates standalone SVG markup for headless export and CI/CD rendering.
 */
export function renderPscadSvg(
  project: PscadProjectLike,
  options?: { theme?: "light" | "dark"; moduleName?: string } & PscadViewportOptions,
): string {
  const diag = buildPscadDiagram(project, options?.moduleName, options);
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const c of diag.cells) {
    if (c.x !== undefined && c.y !== undefined) {
      const labelPadX = c.data?.["kind"] === "component" ? 24 : 0;
      const topPadY = c.data?.["kind"] === "bus" ? 18 : 0;
      const bottomPadY = c.data?.["kind"] === "component" ? (c.data?.["ratingSubtitle"] ? 30 : 18) : 0;
      if (c.x - labelPadX < minX) minX = c.x - labelPadX;
      if (c.y - topPadY < minY) minY = c.y - topPadY;
      const w = c.width ?? 60;
      const h = c.height ?? 60;
      if (c.x + w + labelPadX > maxX) maxX = c.x + w + labelPadX;
      if (c.y + h + bottomPadY > maxY) maxY = c.y + h + bottomPadY;
    } else if (c.shape === "edge") {
      const srcPt = (c.data?.["sourcePoint"] as { x?: number; y?: number } | undefined) ?? c.source;
      const tgtPt = (c.data?.["targetPoint"] as { x?: number; y?: number } | undefined) ?? c.target;
      const pts = [srcPt, ...(c.vertices ?? []), tgtPt];
      for (const p of pts) {
        if (p?.x !== undefined && p?.y !== undefined) {
          if (p.x < minX) minX = p.x;
          if (p.y < minY) minY = p.y;
          if (p.x > maxX) maxX = p.x;
          if (p.y > maxY) maxY = p.y;
        }
      }
    }
  }

  if (!isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 800;
    maxY = 600;
  }

  const padding = 44;
  const vbX = Math.round(minX - padding);
  let vbY = Math.round(minY - padding);
  const vbW = Math.round(maxX - minX + 2 * padding);
  let vbH = Math.round(maxY - minY + 2 * padding);

  // Prevent ultra-flat ribbon aspect ratios on 1D horizontal schematics without excessive letterboxing
  if (project.projectType !== "library" && vbH < vbW * 0.22) {
    const targetH = Math.round(vbW * 0.22);
    const extraH = targetH - vbH;
    vbY = Math.round(vbY - extraH / 2);
    vbH = targetH;
  }

  const isDark = options?.theme === "dark" || (!options?.theme && project.projectType !== "library");
  const bgColor = isDark ? "#0f172a" : "#ffffff";
  const gridDotColor = isDark ? "#334155" : "#e2e8f0";

  let elementsSvg = "";

  const renderCellSvg = (c: X6CellData): string => {
    if (c.x === undefined || c.y === undefined) return "";
    const w = c.width ?? 60;
    const h = c.height ?? 60;
    const cellKind = String(c.data?.["kind"] ?? "component");
    const lineNo = c.data?.["line"];
    const lineAttr = typeof lineNo === "number" && lineNo > 0 ? ` data-line="${lineNo}"` : "";
    const dataAttrs = ` data-id="${escapeHtml(c.id)}" data-kind="${escapeHtml(cellKind)}"${lineAttr}`;
    const wirelessTip = typeof c.data?.["wirelessTooltip"] === "string" ? c.data["wirelessTooltip"] : undefined;
    const titleEl = wirelessTip ? `    <title>${escapeHtml(wirelessTip)}</title>\n` : "";

    if (cellKind === "junction") {
      if (project.projectType === "library") return "";
      const pos = c.data?.["position"] as { x?: number; y?: number } | undefined;
      const jx = pos?.x ?? c.x + 2.5;
      const jy = pos?.y ?? c.y + 2.5;
      return `  <circle cx="${jx}" cy="${jy}" r="2.5" fill="${isDark ? "#f8fafc" : "#0f172a"}" />\n`;
    } else if (cellKind === "bus") {
      const vbase = Number(c.data?.["vbase"] ?? 230);
      const color = vbase >= 200 ? "#ef4444" : vbase >= 69 ? "#f59e0b" : "#38bdf8";
      const busLabel = `${String(c.data?.["name"] ?? c.id)} (${vbase} kV)`;
      let res = `  <g transform="translate(${c.x}, ${c.y})"${dataAttrs} style="cursor: pointer;">\n`;
      res += `    <rect width="${w}" height="${h}" rx="2.5" fill="${color}" />\n`;
      res += `    <text x="${w / 2}" y="-6" fill="${color}" font-size="10" font-weight="bold" font-family="monospace" text-anchor="middle">${escapeHtml(busLabel)}</text>\n`;
      res += `  </g>\n`;
      return res;
    } else if (cellKind === "sticky") {
      const lines = String(c.data?.["text"] || "").split("\n");
      const isBanner = w > 400;
      const fill = isDark ? "rgba(30, 41, 59, 0.92)" : isBanner ? "#fffbeb" : "#fef3c7";
      const stroke = isDark ? "#0284c7" : isBanner ? "#f59e0b" : "#d97706";
      const textColor = isDark ? "#e2e8f0" : "#1e293b";
      let res = `  <g transform="translate(${c.x}, ${c.y})"${dataAttrs}>\n`;
      res += `    <rect width="${w}" height="${h}" rx="5" fill="${fill}" stroke="${stroke}" stroke-width="1.2" />\n`;
      let textY = 17;
      for (let i = 0; i < Math.min(lines.length, 12); i++) {
        const line = lines[i]!;
        const fw = i === 0 ? ' font-weight="bold"' : "";
        const fillLine = i === 0 && isDark ? "#38bdf8" : textColor;
        res += `    <text x="12" y="${textY}" fill="${fillLine}" font-size="${i === 0 ? 11 : 10}"${fw} font-family="sans-serif">${escapeHtml(line)}</text>\n`;
        textY += 15;
      }
      res += `  </g>\n`;
      return res;
    } else if (c.markup && Array.isArray(c.markup) && c.markup.length > 0) {
      const rotStr = c.angle ? ` rotate(${c.angle}, ${w / 2}, ${h / 2})` : "";
      let res = `  <g transform="translate(${c.x}, ${c.y})${rotStr}"${dataAttrs} style="cursor: pointer;">\n${titleEl}`;
      for (const m of c.markup) {
        const merged: X6MarkupAttr = {
          ...(m.attrs || {}),
          ...(m.selector ? c.attrs?.[m.selector] : undefined),
        };
        if (merged.fill === "none" && (merged.fontSize === 0 || merged["font-size"] === 0)) continue;
        if (m.tagName === "rect") {
          const rx = merged.rx ? ` rx="${merged.rx}"` : "";
          const ry = merged.ry ? ` ry="${merged.ry}"` : "";
          const stroke = merged.stroke ? ` stroke="${resolveVar(merged.stroke, isDark)}"` : "";
          const fill = resolveVar(merged.fill, isDark) ?? "none";
          const sw = merged.strokeWidth ?? merged["stroke-width"];
          const swStr = sw ? ` stroke-width="${sw}"` : "";
          res += `    <rect x="${merged.x ?? 0}" y="${merged.y ?? 0}" width="${merged.width ?? w}" height="${merged.height ?? h}" fill="${fill}"${stroke}${swStr}${rx}${ry} />\n`;
        } else if (m.tagName === "circle") {
          const stroke = merged.stroke ? ` stroke="${resolveVar(merged.stroke, isDark)}"` : "";
          const fill = resolveVar(merged.fill, isDark) ?? "none";
          const sw = merged.strokeWidth ?? merged["stroke-width"];
          const swStr = sw ? ` stroke-width="${sw}"` : "";
          res += `    <circle cx="${merged.cx ?? w / 2}" cy="${merged.cy ?? h / 2}" r="${merged.r ?? 10}" fill="${fill}"${stroke}${swStr} />\n`;
        } else if (m.tagName === "ellipse") {
          const stroke = merged.stroke ? ` stroke="${resolveVar(merged.stroke, isDark)}"` : "";
          const fill = resolveVar(merged.fill, isDark) ?? "none";
          const sw = merged.strokeWidth ?? merged["stroke-width"] ?? 1.5;
          const swStr = sw ? ` stroke-width="${sw}"` : "";
          res += `    <ellipse cx="${merged.cx ?? w / 2}" cy="${merged.cy ?? h / 2}" rx="${merged.rx ?? 10}" ry="${merged.ry ?? 10}" fill="${fill}"${stroke}${swStr} />\n`;
        } else if (m.tagName === "line") {
          const stroke = merged.stroke ? ` stroke="${resolveVar(merged.stroke, isDark)}"` : ' stroke="#0284c7"';
          const sw = merged.strokeWidth ?? merged["stroke-width"] ?? 1.5;
          const sda = merged.strokeDasharray ?? merged["stroke-dasharray"];
          const sdaStr = sda ? ` stroke-dasharray="${sda}"` : "";
          res += `    <line x1="${merged.x1}" y1="${merged.y1}" x2="${merged.x2}" y2="${merged.y2}"${stroke} stroke-width="${sw}"${sdaStr} />\n`;
        } else if (m.tagName === "path") {
          const stroke = merged.stroke ? ` stroke="${resolveVar(merged.stroke, isDark)}"` : ' stroke="#0284c7"';
          const fill = resolveVar(merged.fill, isDark) ?? "none";
          const sw = merged.strokeWidth ?? merged["stroke-width"] ?? 1.5;
          const transform = merged.transform ? ` transform="${merged.transform}"` : "";
          res += `    <path d="${merged.d}" fill="${fill}"${stroke} stroke-width="${sw}"${transform} />\n`;
        } else if (m.tagName === "polygon" || m.tagName === "polyline") {
          const stroke = merged.stroke ? ` stroke="${resolveVar(merged.stroke, isDark)}"` : "";
          const fill = resolveVar(merged.fill, isDark) ?? "none";
          const sw = merged.strokeWidth ?? merged["stroke-width"];
          const swStr = sw ? ` stroke-width="${sw}"` : "";
          res += `    <${m.tagName} points="${merged.points}" fill="${fill}"${stroke}${swStr} />\n`;
        } else if (m.tagName === "text") {
          const textVal = escapeHtml(String(merged.text ?? ""));
          if (!textVal) continue;
          const refXNum = merged.refX !== undefined ? Number(merged.refX) : undefined;
          const refYNum = merged.refY !== undefined ? Number(merged.refY) : undefined;
          const tx =
            refXNum !== undefined && !isNaN(refXNum) ? (refXNum <= 1 ? refXNum * w : refXNum) : (merged.x ?? w / 2);
          const ty =
            refYNum !== undefined && !isNaN(refYNum) ? (refYNum <= 1 ? refYNum * h : refYNum) : (merged.y ?? h + 10);
          const fill = resolveVar(merged.fill, isDark) ?? (isDark ? "#f8fafc" : "#0f172a");
          const fs = merged.fontSize ?? merged["font-size"] ?? 9;
          const fw = merged.fontWeight ?? merged["font-weight"] ?? "bold";
          const ff = merged.fontFamily ?? merged["font-family"] ?? "sans-serif";
          const ta = merged.textAnchor ?? merged["text-anchor"] ?? "middle";
          const dbl =
            merged.textVerticalAnchor === "middle" || merged["text-vertical-anchor"] === "middle"
              ? ' dominant-baseline="middle"'
              : "";
          const transform = merged.transform ? ` transform="${merged.transform}"` : "";
          res += `    <text x="${tx}" y="${ty}" fill="${fill}" font-size="${fs}" font-weight="${fw}" font-family="${ff}" text-anchor="${ta}"${dbl}${transform}>${textVal}</text>\n`;
        }
      }
      res += `  </g>\n`;
      return res;
    } else {
      const rawName = String(c.data?.["name"] || c.id);
      const name = rawName.includes(":") ? rawName.split(":").pop()! : rawName;
      const defn = String(c.data?.["definition"] || "Component");
      const rotStr = c.angle ? ` rotate(${c.angle}, ${w / 2}, ${h / 2})` : "";
      let res = `  <g transform="translate(${c.x}, ${c.y})${rotStr}"${dataAttrs} style="cursor: pointer;">\n${titleEl}`;
      res += `    <rect width="${w}" height="${h}" rx="4" fill="${isDark ? "#1e293b" : "#f1f5f9"}" stroke="#38bdf8" stroke-width="1.5" />\n`;
      res += `    <text x="${w / 2}" y="${h / 2 - 4}" fill="${isDark ? "#f8fafc" : "#0f172a"}" font-size="10" font-weight="bold" font-family="sans-serif" text-anchor="middle">${escapeHtml(name)}</text>\n`;
      res += `    <text x="${w / 2}" y="${h / 2 + 10}" fill="#64748b" font-size="8" font-family="sans-serif" text-anchor="middle">${escapeHtml(defn)}</text>\n`;
      res += `  </g>\n`;
      return res;
    }
  };

  // 1. Render background cells (zIndex < 0, e.g. Category Cards) first
  const bgCells = diag.cells.filter((c) => c.shape !== "edge" && (c.zIndex ?? 0) < 0);
  for (const c of bgCells) {
    elementsSvg += renderCellSvg(c);
  }

  // 2. Render edges (wires and dividers) so they sit ON TOP of card backgrounds
  for (const c of diag.cells) {
    if (c.shape === "edge" && c.source && c.target) {
      const srcPt = (c.data?.["sourcePoint"] as { x?: number; y?: number } | undefined) ?? c.source;
      const tgtPt = (c.data?.["targetPoint"] as { x?: number; y?: number } | undefined) ?? c.target;
      if (srcPt?.x === undefined || tgtPt?.x === undefined) continue;
      let pathData = `M ${srcPt.x} ${srcPt.y}`;
      if (c.vertices) {
        for (const v of c.vertices) {
          pathData += ` L ${v.x} ${v.y}`;
        }
      }
      pathData += ` L ${tgtPt.x} ${tgtPt.y}`;
      const lineAttrs = c.attrs?.["line"] as
        { stroke?: string; strokeWidth?: number; strokeDasharray?: string } | undefined;
      const stroke = resolveVar(lineAttrs?.stroke, isDark) ?? "#0284c7";
      const sw = lineAttrs?.strokeWidth ?? 2;
      const sda = lineAttrs?.strokeDasharray ? ` stroke-dasharray="${lineAttrs.strokeDasharray}"` : "";
      const lineNo = c.data?.["line"];
      const lineAttr = typeof lineNo === "number" && lineNo > 0 ? ` data-line="${lineNo}"` : "";
      elementsSvg += `  <path d="${pathData}" fill="none" stroke="${stroke}" stroke-width="${sw}"${sda} stroke-linecap="round" data-id="${escapeHtml(c.id)}"${lineAttr} />\n`;
    }
  }

  // 3. Render foreground nodes sorted by zIndex
  const fgCells = [...diag.cells.filter((c) => c.shape !== "edge" && (c.zIndex ?? 0) >= 0)].sort(
    (a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0),
  );
  for (const c of fgCells) {
    elementsSvg += renderCellSvg(c);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" width="100%" height="100%" style="background-color: ${bgColor};">
  <defs>
    <pattern id="grid" width="20" height="20" patternUnits="userSpaceOnUse">
      <circle cx="1" cy="1" r="1" fill="${gridDotColor}" />
    </pattern>
  </defs>
  <rect x="${vbX - 2000}" y="${vbY - 2000}" width="${vbW + 4000}" height="${vbH + 4000}" fill="url(#grid)" />
${elementsSvg}
</svg>`;
}
