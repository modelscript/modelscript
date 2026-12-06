// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  PanelButton,
  PanelDataGrid,
  PanelKpiStrip,
  PanelShell,
  PanelSvgStage,
  PanelTabBar,
  PanelToolbar,
  type LanguagePanelProps,
  type PanelDataGridColumn,
} from "@modelscript/design-tokens/panel";
import React, { useEffect, useMemo, useState } from "react";
import { parseSpice } from "../parser/spice-parser.js";
import { solveOp } from "../solvers/index.js";
import type { ComponentKind, OperatingPoint, SpiceCircuit, SpiceComponent, SpiceDirective } from "../types.js";

type SpiceTab = "diagram" | "components" | "directives" | "op";

interface SpiceOpRow {
  node: string;
  voltage: number;
}

function escXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function trunc(str: string, maxLen: number): string {
  return str.length > maxLen ? `${str.slice(0, maxLen - 1)}…` : str;
}

function isGroundNode(node: string): boolean {
  const n = node.trim().toUpperCase();
  return n === "0" || n === "GND" || n === "VSS" || n === "GROUND";
}

function formatEngineering(val: number, unit = ""): string {
  if (!Number.isFinite(val)) return String(val);
  if (val === 0) return `0${unit}`;
  const abs = Math.abs(val);
  const prefixes: Array<[number, string]> = [
    [1e9, "G"],
    [1e6, "M"],
    [1e3, "k"],
    [1, ""],
    [1e-3, "m"],
    [1e-6, "µ"],
    [1e-9, "n"],
    [1e-12, "p"],
    [1e-15, "f"],
  ];
  for (const [scale, suffix] of prefixes) {
    if (abs >= scale) {
      const scaled = val / scale;
      const rounded =
        Math.abs(scaled) >= 100 ? scaled.toFixed(0) : Math.abs(scaled) >= 10 ? scaled.toFixed(1) : scaled.toFixed(2);
      return `${rounded.replace(/\.00$/, "").replace(/(\.\d)0$/, "$1")}${suffix}${unit}`;
    }
  }
  return `${val.toExponential(1)}${unit}`;
}

function formatCompLabel(c: SpiceComponent): string {
  const unit =
    c.kind === "R"
      ? "Ω"
      : c.kind === "C"
        ? "F"
        : c.kind === "L"
          ? "H"
          : c.kind === "V"
            ? "V"
            : c.kind === "I"
              ? "A"
              : "";
  if (c.value !== undefined) return formatEngineering(c.value, unit);
  if (c.sourceSpec?.dc !== undefined) return formatEngineering(c.sourceSpec.dc, unit);
  if (c.sourceSpec?.waveform) return c.sourceSpec.waveform.kind;
  return c.subcktName ?? c.model ?? c.rawValueExpr ?? "";
}

function lookupVoltage(opResult: OperatingPoint | null, node: string): number | undefined {
  if (!opResult) return undefined;
  const direct = opResult.nodeVoltages.get(node);
  if (direct !== undefined) return direct;
  const upper = node.toUpperCase();
  const byUpper = opResult.nodeVoltages.get(upper);
  if (byUpper !== undefined) return byUpper;
  for (const [k, v] of opResult.nodeVoltages.entries()) {
    if (k.toUpperCase() === upper) return v;
  }
  return isGroundNode(node) ? 0 : undefined;
}

function lookupBranchCurrent(opResult: OperatingPoint | null, name: string): number | undefined {
  if (!opResult) return undefined;
  const direct = opResult.branchCurrents.get(name);
  if (direct !== undefined) return direct;
  const upper = name.toUpperCase();
  for (const [k, v] of opResult.branchCurrents.entries()) {
    if (k.toUpperCase() === upper) return v;
  }
  return undefined;
}

function kindColor(kind: ComponentKind, isDark: boolean): string {
  switch (kind) {
    case "V":
    case "I":
    case "E":
    case "F":
    case "G":
    case "H":
      return isDark ? "#fbbf24" : "#d97706";
    case "R":
      return isDark ? "#38bdf8" : "#0284c7";
    case "C":
      return isDark ? "#60a5fa" : "#2563eb";
    case "L":
      return isDark ? "#c084fc" : "#7c3aed";
    case "D":
    case "Q":
    case "M":
    case "J":
      return isDark ? "#34d399" : "#059669";
    case "X":
      return isDark ? "#f472b6" : "#db2777";
    default:
      return isDark ? "#94a3b8" : "#475569";
  }
}

function renderComponentGlyph(kind: ComponentKind, cx: number, cy: number, color: string, bg: string): string {
  switch (kind) {
    case "R":
      return (
        `<rect x="${cx - 18}" y="${cy - 7}" width="36" height="14" rx="2" fill="${bg}" stroke="${color}" stroke-width="1.8" />` +
        `<path d="M ${cx - 13} ${cy} L ${cx - 9} ${cy - 4} L ${cx - 3} ${cy + 4} L ${cx + 3} ${cy - 4} L ${cx + 9} ${cy + 4} L ${cx + 13} ${cy}" fill="none" stroke="${color}" stroke-width="1.5" />`
      );
    case "C":
      return (
        `<rect x="${cx - 10}" y="${cy - 12}" width="20" height="24" fill="${bg}" />` +
        `<line x1="${cx - 4}" y1="${cy - 11}" x2="${cx - 4}" y2="${cy + 11}" stroke="${color}" stroke-width="2.4" />` +
        `<line x1="${cx + 4}" y1="${cy - 11}" x2="${cx + 4}" y2="${cy + 11}" stroke="${color}" stroke-width="2.4" />`
      );
    case "L":
      return (
        `<rect x="${cx - 18}" y="${cy - 8}" width="36" height="16" fill="${bg}" />` +
        `<path d="M ${cx - 16} ${cy + 2} A 5 6 0 0 1 ${cx - 6} ${cy + 2} A 5 6 0 0 1 ${cx + 4} ${cy + 2} A 5 6 0 0 1 ${cx + 14} ${cy + 2}" fill="none" stroke="${color}" stroke-width="2" />`
      );
    case "V":
      return (
        `<circle cx="${cx}" cy="${cy}" r="13" fill="${bg}" stroke="${color}" stroke-width="2" />` +
        `<text x="${cx}" y="${cy + 4}" text-anchor="middle" fill="${color}" font-size="11" font-weight="700">V</text>`
      );
    case "I":
      return (
        `<circle cx="${cx}" cy="${cy}" r="13" fill="${bg}" stroke="${color}" stroke-width="2" />` +
        `<line x1="${cx - 6}" y1="${cy}" x2="${cx + 6}" y2="${cy}" stroke="${color}" stroke-width="1.8" />` +
        `<polygon points="${cx + 7},${cy} ${cx + 2},${cy - 3.5} ${cx + 2},${cy + 3.5}" fill="${color}" />`
      );
    case "D":
      return (
        `<rect x="${cx - 12}" y="${cy - 11}" width="24" height="22" fill="${bg}" />` +
        `<polygon points="${cx - 8},${cy - 8} ${cx - 8},${cy + 8} ${cx + 6},${cy}" fill="${color}" fill-opacity="0.25" stroke="${color}" stroke-width="1.8" />` +
        `<line x1="${cx + 7}" y1="${cy - 9}" x2="${cx + 7}" y2="${cy + 9}" stroke="${color}" stroke-width="2.2" />`
      );
    default:
      return (
        `<rect x="${cx - 14}" y="${cy - 10}" width="28" height="20" rx="4" fill="${bg}" stroke="${color}" stroke-width="1.8" />` +
        `<text x="${cx}" y="${cy + 3.5}" text-anchor="middle" fill="${color}" font-size="10.5" font-weight="700">${escXml(kind)}</text>`
      );
  }
}

function pinLabelsForKind(kind: ComponentKind, count: number): string[] {
  if (kind === "Q") return ["C", "B", "E", "S"].slice(0, count);
  if (kind === "M") return ["D", "G", "S", "B"].slice(0, count);
  if (kind === "J") return ["D", "G", "S"].slice(0, count);
  return Array.from({ length: count }, (_, i) => `p${i + 1}`);
}

function renderSpiceTopologySvg(opts: {
  circuit: SpiceCircuit | null;
  opResult: OperatingPoint | null;
  theme: "dark" | "light";
}): string {
  const { circuit, opResult, theme } = opts;
  if (!circuit || circuit.components.length === 0) return "";

  const isDark = theme === "dark";
  const pal = {
    bg: isDark ? "#0b0f19" : "#f8fafc",
    grid: isDark ? "rgba(148,163,184,0.08)" : "rgba(15,23,42,0.06)",
    cardBg: isDark ? "#131b2e" : "#ffffff",
    cardBorder: isDark ? "#2a3958" : "#cbd5e1",
    headerText: isDark ? "#f1f5f9" : "#0f172a",
    text: isDark ? "#e2e8f0" : "#1e293b",
    muted: isDark ? "#94a3b8" : "#64748b",
    wire: isDark ? "#64748b" : "#94a3b8",
    nodeFill: isDark ? "#0f172a" : "#ffffff",
    nodeStroke: isDark ? "#38bdf8" : "#0284c7",
    gndStroke: isDark ? "#94a3b8" : "#475569",
    opPosBg: isDark ? "rgba(16,185,129,0.2)" : "rgba(5,150,105,0.12)",
    opPosFg: isDark ? "#34d399" : "#059669",
    opNegBg: isDark ? "rgba(244,63,94,0.2)" : "rgba(225,29,72,0.12)",
    opNegFg: isDark ? "#fb7185" : "#e11d48",
    opZeroBg: isDark ? "rgba(148,163,184,0.16)" : "rgba(100,116,139,0.12)",
    opZeroFg: isDark ? "#cbd5e1" : "#475569",
    labelBg: isDark ? "rgba(11,15,25,0.9)" : "rgba(255,255,255,0.92)",
  };

  const components = circuit.components;
  const allNodeSet = new Set<string>();
  const nonGroundAdj = new Map<string, Set<string>>();
  const sourceSeedNodes: string[] = [];

  for (const c of components) {
    for (const n of c.nodes) {
      if (!n) continue;
      allNodeSet.add(n);
      if (!isGroundNode(n) && !nonGroundAdj.has(n)) {
        nonGroundAdj.set(n, new Set());
      }
    }
    const nonGnd = c.nodes.filter((n) => n && !isGroundNode(n));
    if ((c.kind === "V" || c.kind === "I") && nonGnd.length > 0) {
      sourceSeedNodes.push(nonGnd[0]!);
    }
    for (let i = 0; i < nonGnd.length; i++) {
      for (let j = i + 1; j < nonGnd.length; j++) {
        nonGroundAdj.get(nonGnd[i]!)?.add(nonGnd[j]!);
        nonGroundAdj.get(nonGnd[j]!)?.add(nonGnd[i]!);
      }
    }
  }

  // BFS order for non-ground nodes
  const orderedNodes: string[] = [];
  const visited = new Set<string>();
  const queue: string[] = [];
  const allNonGround = Array.from(nonGroundAdj.keys());
  for (const seed of sourceSeedNodes) {
    if (!visited.has(seed)) {
      visited.add(seed);
      queue.push(seed);
    }
  }
  const runBfs = () => {
    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      orderedNodes.push(cur);
      for (const nb of nonGroundAdj.get(cur) ?? []) {
        if (!visited.has(nb)) {
          visited.add(nb);
          queue.push(nb);
        }
      }
    }
  };
  runBfs();
  for (const n of allNonGround) {
    if (!visited.has(n)) {
      visited.add(n);
      queue.push(n);
      runBfs();
    }
  }

  const hasGround = Array.from(allNodeSet).some(isGroundNode);
  const colsPerRow = Math.min(4, Math.max(2, Math.ceil(Math.sqrt(Math.max(1, orderedNodes.length)))));
  const colSpacing = 220;
  const rowSpacing = 180;
  const startX = 110;
  const startY = 126;

  const nodePos = new Map<string, { x: number; y: number }>();
  orderedNodes.forEach((n, idx) => {
    const col = idx % colsPerRow;
    const row = Math.floor(idx / colsPerRow);
    // Stagger odd rows slightly so horizontal chains don't overlap edges
    const staggerY = col % 2 === 1 && orderedNodes.length > 2 ? 22 : 0;
    nodePos.set(n, {
      x: startX + col * colSpacing,
      y: startY + row * rowSpacing + staggerY,
    });
  });

  const numRows = Math.max(1, Math.ceil(orderedNodes.length / colsPerRow));
  const numCols = Math.min(colsPerRow, Math.max(1, orderedNodes.length));
  const width = Math.max(720, startX * 2 + Math.max(0, numCols - 1) * colSpacing);
  const groundRailY = startY + (numRows - 1) * rowSpacing + 145;
  const height = Math.max(380, hasGround ? groundRailY + 70 : startY + numRows * rowSpacing + 40);

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;">`,
  );
  parts.push(`<defs>`);
  parts.push(
    `  <pattern id="spice-grid" width="24" height="24" patternUnits="userSpaceOnUse"><path d="M 24 0 L 0 0 0 24" fill="none" stroke="${pal.grid}" stroke-width="1"/></pattern>`,
  );
  parts.push(`</defs>`);
  parts.push(`<rect width="${width}" height="${height}" fill="${pal.bg}" />`);
  parts.push(`<rect width="${width}" height="${height}" fill="url(#spice-grid)" />`);

  // Header & OP badge
  const titleText = circuit.title ? `${circuit.title} — Circuit Topology` : "SPICE Circuit Topology";
  parts.push(
    `<text x="32" y="34" fill="${pal.headerText}" font-size="15" font-weight="700">${escXml(trunc(titleText, 56))}</text>`,
  );
  parts.push(
    `<text x="32" y="52" fill="${pal.muted}" font-size="11.5">${components.length} components · ${orderedNodes.length} electrical nodes${hasGround ? " + GND" : ""}</text>`,
  );

  if (opResult) {
    const badgeText = opResult.converged ? `DC .OP Solved (${opResult.iterations} iter)` : `DC .OP No Convergence`;
    const bFg = opResult.converged ? pal.opPosFg : pal.opNegFg;
    const bBg = opResult.converged ? pal.opPosBg : pal.opNegBg;
    const bw = badgeText.length * 6.6 + 20;
    parts.push(
      `<rect x="${width - 32 - bw}" y="20" width="${bw}" height="22" rx="6" fill="${bBg}" stroke="${bFg}" stroke-opacity="0.45" />`,
    );
    parts.push(
      `<text x="${width - 32 - bw / 2}" y="35" text-anchor="middle" fill="${bFg}" font-size="11" font-weight="700">${escXml(badgeText)}</text>`,
    );
  }

  // Ground rail at bottom if any node is ground
  if (hasGround) {
    const railX1 = 60;
    const railX2 = width - 60;
    parts.push(
      `<line x1="${railX1}" y1="${groundRailY}" x2="${railX2}" y2="${groundRailY}" stroke="${pal.gndStroke}" stroke-width="2.5" />`,
    );
    const gx = width / 2;
    parts.push(
      `<line x1="${gx}" y1="${groundRailY}" x2="${gx}" y2="${groundRailY + 12}" stroke="${pal.gndStroke}" stroke-width="2" />`,
    );
    parts.push(
      `<line x1="${gx - 14}" y1="${groundRailY + 12}" x2="${gx + 14}" y2="${groundRailY + 12}" stroke="${pal.gndStroke}" stroke-width="2" />`,
    );
    parts.push(
      `<line x1="${gx - 9}" y1="${groundRailY + 17}" x2="${gx + 9}" y2="${groundRailY + 17}" stroke="${pal.gndStroke}" stroke-width="1.8" />`,
    );
    parts.push(
      `<line x1="${gx - 4}" y1="${groundRailY + 22}" x2="${gx + 4}" y2="${groundRailY + 22}" stroke="${pal.gndStroke}" stroke-width="1.5" />`,
    );
    parts.push(
      `<text x="${gx + 22}" y="${groundRailY + 19}" fill="${pal.muted}" font-size="11" font-weight="700" font-family="ui-monospace, monospace">GND (0)${opResult ? " · 0.000 V" : ""}</text>`,
    );
  }

  // Classify 2-terminal vs multi-terminal components
  const twoTermComps: SpiceComponent[] = [];
  const multiTermComps: SpiceComponent[] = [];
  for (const c of components) {
    if (c.nodes.length === 2) twoTermComps.push(c);
    else if (c.nodes.length >= 3) multiTermComps.push(c);
  }

  // Parallel edge indexing for 2-terminal components
  const pairCounts = new Map<string, number>();
  const pairSeen = new Map<string, number>();
  const pairKeyFor = (n1: string, n2: string): string => {
    const a = isGroundNode(n1) ? "__GND__" : n1;
    const b = isGroundNode(n2) ? "__GND__" : n2;
    return a < b ? `${a}::${b}` : `${b}::${a}`;
  };
  for (const c of twoTermComps) {
    const k = pairKeyFor(c.nodes[0]!, c.nodes[1]!);
    pairCounts.set(k, (pairCounts.get(k) ?? 0) + 1);
  }

  // Render 2-terminal components
  for (const c of twoTermComps) {
    const n1 = c.nodes[0]!;
    const n2 = c.nodes[1]!;
    const g1 = isGroundNode(n1);
    const g2 = isGroundNode(n2);
    const k = pairKeyFor(n1, n2);
    const total = pairCounts.get(k) ?? 1;
    const idx = pairSeen.get(k) ?? 0;
    pairSeen.set(k, idx + 1);
    const offsetIdx = idx - (total - 1) / 2;

    let p1: { x: number; y: number };
    let p2: { x: number; y: number };

    if (g1 && g2) {
      p1 = { x: width / 2 - 40, y: groundRailY };
      p2 = { x: width / 2 + 40, y: groundRailY };
    } else if (g2) {
      const anchor = nodePos.get(n1) ?? { x: startX, y: startY };
      p1 = { x: anchor.x + offsetIdx * 62, y: anchor.y };
      p2 = { x: anchor.x + offsetIdx * 62, y: groundRailY };
    } else if (g1) {
      const anchor = nodePos.get(n2) ?? { x: startX, y: startY };
      p1 = { x: anchor.x + offsetIdx * 62, y: groundRailY };
      p2 = { x: anchor.x + offsetIdx * 62, y: anchor.y };
    } else {
      p1 = nodePos.get(n1) ?? { x: startX, y: startY };
      p2 = nodePos.get(n2) ?? { x: startX + 120, y: startY };
    }

    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const curve = !g1 && !g2 ? offsetIdx * 54 : 0;

    // Quadratic bezier midpoint at t=0.5 is 0.5*(0.5*(p1+p2) + c)
    const ctrlX = (p1.x + p2.x) / 2 + nx * curve;
    const ctrlY = (p1.y + p2.y) / 2 + ny * curve;
    const midX = 0.25 * p1.x + 0.5 * ctrlX + 0.25 * p2.x;
    const midY = 0.25 * p1.y + 0.5 * ctrlY + 0.25 * p2.y;

    const color = kindColor(c.kind, isDark);
    const lineAttr = c.span?.startLine ? ` data-line="${c.span.startLine}"` : "";
    const valStr = formatCompLabel(c);
    const branchI = lookupBranchCurrent(opResult, c.name);
    const iStr = branchI !== undefined ? ` · ${formatEngineering(branchI, "A")}` : "";

    parts.push(
      `<g data-entity-id="${escXml(c.name)}" data-entity-kind="component"${lineAttr} style="cursor:${c.span?.startLine ? "pointer" : "default"};">`,
    );
    if ((g1 || g2) && !(g1 && g2)) {
      const nonGndAnchor = g2 ? nodePos.get(n1) : nodePos.get(n2);
      if (nonGndAnchor && Math.abs(offsetIdx) > 0.01) {
        parts.push(
          `<line x1="${nonGndAnchor.x}" y1="${nonGndAnchor.y}" x2="${p1.x}" y2="${nonGndAnchor.y}" stroke="${pal.wire}" stroke-width="1.8" />`,
        );
      }
      parts.push(
        `<line x1="${p1.x}" y1="${p1.y}" x2="${p2.x}" y2="${p2.y}" stroke="${pal.wire}" stroke-width="1.8" />`,
      );
    } else {
      parts.push(
        `<path d="M ${p1.x} ${p1.y} Q ${ctrlX} ${ctrlY} ${p2.x} ${p2.y}" fill="none" stroke="${pal.wire}" stroke-width="1.8" />`,
      );
    }

    parts.push(renderComponentGlyph(c.kind, midX, midY, color, pal.bg));

    const labelLine = `${c.name}${valStr ? ` ${valStr}` : ""}${iStr}`;
    const lblW = Math.max(48, labelLine.length * 6.3 + 12);
    const lblY = g1 || g2 ? midY - 22 : midY - 24;
    parts.push(
      `<rect x="${midX - lblW / 2}" y="${lblY}" width="${lblW}" height="16" rx="4" fill="${pal.labelBg}" stroke="${color}" stroke-opacity="0.45" stroke-width="0.8" />`,
    );
    parts.push(
      `<text x="${midX}" y="${lblY + 11.5}" text-anchor="middle" fill="${pal.text}" font-size="10" font-weight="600" font-family="ui-monospace, monospace">${escXml(trunc(labelLine, 22))}</text>`,
    );
    parts.push(`</g>`);
  }

  // Render multi-terminal components (Q, M, J, X, E, F, G, H, etc.)
  multiTermComps.forEach((c, mIdx) => {
    const connectedNonGnd = c.nodes.filter((n) => n && !isGroundNode(n));
    let cx = startX + mIdx * 90;
    let cy = startY + 70;
    if (connectedNonGnd.length > 0) {
      let sx = 0;
      let sy = 0;
      let cnt = 0;
      for (const n of connectedNonGnd) {
        const p = nodePos.get(n);
        if (p) {
          sx += p.x;
          sy += p.y;
          cnt++;
        }
      }
      if (cnt > 0) {
        cx = sx / cnt;
        cy = sy / cnt + (mIdx % 2 === 0 ? 52 : -52);
      }
    }

    const color = kindColor(c.kind, isDark);
    const lineAttr = c.span?.startLine ? ` data-line="${c.span.startLine}"` : "";
    const pinLabels = pinLabelsForKind(c.kind, c.nodes.length);
    const valStr = formatCompLabel(c);

    parts.push(
      `<g data-entity-id="${escXml(c.name)}" data-entity-kind="component"${lineAttr} style="cursor:${c.span?.startLine ? "pointer" : "default"};">`,
    );

    c.nodes.forEach((n, pinIdx) => {
      if (!n) return;
      const target = isGroundNode(n) ? { x: cx, y: groundRailY } : nodePos.get(n);
      if (!target) return;
      parts.push(
        `<line x1="${cx}" y1="${cy}" x2="${target.x}" y2="${target.y}" stroke="${pal.wire}" stroke-width="1.5" stroke-dasharray="3 2" />`,
      );
      const px = cx + (target.x - cx) * 0.34;
      const py = cy + (target.y - cy) * 0.34;
      parts.push(
        `<text x="${px}" y="${py - 3}" text-anchor="middle" fill="${pal.muted}" font-size="9" font-family="ui-monospace, monospace">${escXml(pinLabels[pinIdx] ?? `p${pinIdx + 1}`)}</text>`,
      );
    });

    const boxW = Math.max(66, Math.max(c.name.length, valStr.length) * 6.8 + 18);
    parts.push(
      `<rect x="${cx - boxW / 2}" y="${cy - 18}" width="${boxW}" height="36" rx="7" fill="${pal.cardBg}" stroke="${color}" stroke-width="1.8" />`,
    );
    parts.push(
      `<text x="${cx}" y="${cy - 2}" text-anchor="middle" fill="${color}" font-size="11" font-weight="700" font-family="ui-monospace, monospace">${escXml(trunc(c.name, 14))}</text>`,
    );
    parts.push(
      `<text x="${cx}" y="${cy + 12}" text-anchor="middle" fill="${pal.muted}" font-size="9.5" font-family="ui-monospace, monospace">${escXml(trunc(valStr || c.kind, 16))}</text>`,
    );
    parts.push(`</g>`);
  });

  // Render electrical nodes + DC .OP voltage badges on top
  for (const n of orderedNodes) {
    const p = nodePos.get(n);
    if (!p) continue;
    const v = lookupVoltage(opResult, n);

    parts.push(`<g data-entity-id="${escXml(n)}" data-entity-kind="node">`);
    parts.push(
      `<circle cx="${p.x}" cy="${p.y}" r="6.5" fill="${pal.nodeFill}" stroke="${pal.nodeStroke}" stroke-width="2.4" />`,
    );
    const nodeW = Math.max(36, n.length * 7.2 + 14);
    parts.push(
      `<rect x="${p.x - nodeW / 2}" y="${p.y - 30}" width="${nodeW}" height="18" rx="5" fill="${pal.cardBg}" stroke="${pal.nodeStroke}" stroke-opacity="0.6" stroke-width="1" />`,
    );
    parts.push(
      `<text x="${p.x}" y="${p.y - 17.5}" text-anchor="middle" fill="${pal.text}" font-size="11" font-weight="700" font-family="ui-monospace, monospace">${escXml(trunc(n, 14))}</text>`,
    );

    if (v !== undefined) {
      const vText = `${v >= 0 ? "+" : ""}${v.toFixed(3)} V`;
      const isNearZero = Math.abs(v) < 1e-4;
      const vBg = isNearZero ? pal.opZeroBg : v > 0 ? pal.opPosBg : pal.opNegBg;
      const vFg = isNearZero ? pal.opZeroFg : v > 0 ? pal.opPosFg : pal.opNegFg;
      const vw = vText.length * 6.6 + 14;
      parts.push(
        `<rect x="${p.x - vw / 2}" y="${p.y - 51}" width="${vw}" height="18" rx="5" fill="${vBg}" stroke="${vFg}" stroke-opacity="0.55" stroke-width="1" />`,
      );
      parts.push(
        `<text x="${p.x}" y="${p.y - 38.5}" text-anchor="middle" fill="${vFg}" font-size="10.5" font-weight="700" font-family="ui-monospace, monospace">${escXml(vText)}</text>`,
      );
    }
    parts.push(`</g>`);
  }

  parts.push(`</svg>`);
  return parts.join("\n");
}

export const SpicePanel: React.FC<LanguagePanelProps> = ({ code, dialect, colorMode, mode, isFullScreen, host }) => {
  const isInspectorMode = mode === "inspector";
  const [tab, setTab] = useState<SpiceTab>(() => (isInspectorMode ? "components" : "diagram"));
  const effectiveTab: SpiceTab = isInspectorMode && tab === "diagram" ? "components" : tab;
  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"dark" | "light" | null>(null);
  const [opResult, setOpResult] = useState<OperatingPoint | null>(null);
  const [opError, setOpError] = useState<string | null>(null);
  const canvasTheme = canvasThemeOverride ?? colorMode;

  useEffect(() => {
    setOpResult(null);
    setOpError(null);
  }, [code]);

  const { circuit, error } = useMemo(() => {
    try {
      return { circuit: parseSpice(code || ""), error: null as string | null };
    } catch (e) {
      return { circuit: null, error: e instanceof Error ? e.message : String(e) };
    }
  }, [code]);

  const handleSolveOp = () => {
    if (!circuit) return;
    try {
      setOpError(null);
      setOpResult(solveOp(circuit));
      if (effectiveTab !== "diagram") {
        setTab("op");
      }
    } catch (e) {
      setOpError(e instanceof Error ? e.message : String(e));
    }
  };

  const components = circuit?.components ?? [];
  const directives = circuit?.directives ?? [];
  const opRows = useMemo<SpiceOpRow[]>(
    () => (opResult ? Array.from(opResult.nodeVoltages.entries()).map(([node, voltage]) => ({ node, voltage })) : []),
    [opResult],
  );

  const diagramSvg = useMemo(
    () =>
      renderSpiceTopologySvg({
        circuit,
        opResult,
        theme: canvasTheme,
      }),
    [circuit, opResult, canvasTheme],
  );

  const title = circuit?.title ? `SPICE: ${circuit.title}` : "SPICE Analog Circuit Inspector";

  const componentColumns = useMemo<PanelDataGridColumn<SpiceComponent>[]>(
    () => [
      { key: "name", label: "Name", mono: true, sortable: true, sortValue: (c) => c.name, render: (c) => c.name },
      { key: "kind", label: "Kind", sortable: true, sortValue: (c) => c.kind, render: (c) => c.kind },
      {
        key: "nodes",
        label: "Nodes",
        mono: true,
        sortable: true,
        sortValue: (c) => c.nodes.join(", "),
        render: (c) => c.nodes.join(", "),
      },
      {
        key: "value",
        label: "Value / Model",
        mono: true,
        sortable: true,
        sortValue: (c) => (c.value !== undefined ? String(c.value) : (c.subcktName ?? c.model ?? "")),
        render: (c) => (c.value !== undefined ? String(c.value) : (c.subcktName ?? c.model ?? "—")),
      },
    ],
    [],
  );

  const directiveColumns = useMemo<PanelDataGridColumn<SpiceDirective>[]>(
    () => [
      {
        key: "kind",
        label: "Directive",
        mono: true,
        sortable: true,
        sortValue: (d) => d.kind,
        render: (d) => <strong>{d.kind}</strong>,
      },
      {
        key: "args",
        label: "Arguments",
        mono: true,
        sortable: true,
        sortValue: (d) => d.args.join(" "),
        render: (d) => d.args.join(" ") || "—",
      },
    ],
    [],
  );

  const opColumns = useMemo<PanelDataGridColumn<SpiceOpRow>[]>(
    () => [
      { key: "node", label: "Node", mono: true, sortable: true, sortValue: (r) => r.node, render: (r) => r.node },
      {
        key: "voltage",
        label: "Voltage (V)",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (r) => r.voltage,
        render: (r) => `${r.voltage.toFixed(4)} V`,
      },
    ],
    [],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={`${components.length} components · ${circuit?.models.size ?? 0} models · ${directives.length} directives`}
        actions={
          <>
            <PanelButton variant="primary" onClick={handleSolveOp}>
              Solve DC (.OP)
            </PanelButton>
            {effectiveTab === "diagram" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("spice-circuit-topology.svg", diagramSvg, "image/svg+xml")}
                disabled={!diagramSvg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "spice", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />
      {(error || opError) && (
        <div role="alert" style={{ color: "var(--ms-status-fail-fg, #e11d48)", fontSize: 12, padding: 8 }}>
          {error ?? opError}
        </div>
      )}
      <PanelKpiStrip
        items={[
          { label: "Components", value: components.length },
          { label: "Subcircuits", value: circuit?.subcircuits.size ?? 0 },
          { label: "Models", value: circuit?.models.size ?? 0 },
          {
            label: "DC .OP",
            value: opResult ? (opResult.converged ? `Converged (${opResult.iterations})` : "No Conv") : "Ready",
            tone: opResult ? (opResult.converged ? "success" : "danger") : "neutral",
          },
        ]}
      />
      <PanelTabBar
        activeTab={effectiveTab}
        onSelect={(id) => setTab(id as SpiceTab)}
        tabs={
          isInspectorMode
            ? [
                { id: "components", label: `Components (${components.length})` },
                { id: "directives", label: `Directives (${directives.length})` },
                { id: "op", label: "DC Operating Point" },
              ]
            : [
                { id: "diagram", label: "Circuit Topology" },
                { id: "components", label: `Components (${components.length})` },
                { id: "directives", label: `Directives (${directives.length})` },
                { id: "op", label: "DC Operating Point" },
              ]
        }
      />
      {effectiveTab === "diagram" && (
        <PanelSvgStage
          svg={diagramSvg}
          canvasTheme={canvasTheme}
          onToggleCanvasTheme={() =>
            setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
          }
          onRevealLine={host.onRevealLine}
          emptyMessage="No SPICE components parsed in this netlist."
        />
      )}
      {effectiveTab === "components" && (
        <PanelDataGrid
          rows={components}
          columns={componentColumns}
          rowKey={(c, idx) => `${c.name}-${idx}`}
          searchPlaceholder="Filter SPICE components by name, kind, nodes, or value…"
          onRowClick={(c) => c.span?.startLine && host.onRevealLine?.(c.span.startLine, c.name)}
          emptyMessage="No SPICE components parsed in this netlist."
        />
      )}
      {effectiveTab === "directives" && (
        <PanelDataGrid
          rows={directives}
          columns={directiveColumns}
          rowKey={(d, idx) => `${d.kind}-${idx}`}
          searchPlaceholder="Filter SPICE directives (.tran, .op, .param, .model)…"
          onRowClick={(d) => d.span?.startLine && host.onRevealLine?.(d.span.startLine, d.kind)}
          emptyMessage="No SPICE dot-directives (.tran, .op, .param, .model) parsed."
        />
      )}
      {effectiveTab === "op" &&
        (!opResult ? (
          <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: 12, fontSize: 12, opacity: 0.7 }}>
            Click "Solve DC (.OP)" to compute node voltages and branch currents.
          </div>
        ) : (
          <PanelDataGrid
            rows={opRows}
            columns={opColumns}
            rowKey={(r) => r.node}
            searchPlaceholder="Filter node voltages by node name…"
            emptyMessage="No node voltages computed."
          />
        ))}
    </PanelShell>
  );
};

export default SpicePanel;
