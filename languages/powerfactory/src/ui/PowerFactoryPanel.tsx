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
import React, { useMemo, useState } from "react";
import { parsePowerFactoryText } from "../parser/powerfactory-parser.js";
import type { ElmLne, ElmLod, ElmTerm, PowerFactoryModel } from "../types.js";

type PfTab = "diagram" | "terminals" | "lines" | "machines";

interface PfMachineRow {
  id: string;
  kind: "ElmSym" | "ElmLod";
  name: string;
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

function buildLineFinder(source: string): (name: string, id: string) => number | undefined {
  if (!source) return () => undefined;
  const lines = source.split(/\r?\n/);
  return (name: string, id: string) => {
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if ((id && line.includes(id)) || (name && line.includes(name))) {
        return i + 1;
      }
    }
    return undefined;
  };
}

function resolveBusId(
  ref: string,
  terminals: ElmTerm[],
  byId: Map<string, ElmTerm>,
  byName: Map<string, ElmTerm>,
): string | undefined {
  if (!ref) return undefined;
  if (byId.has(ref)) return ref;
  const named = byName.get(ref);
  if (named) return named.id;
  const lower = ref.toLowerCase();
  const found = terminals.find((t) => t.id.toLowerCase() === lower || t.loc_name.toLowerCase() === lower);
  return found?.id;
}

function kvStrokeColor(uknom: number, isDark: boolean): string {
  if (uknom >= 220) return isDark ? "#f87171" : "#dc2626";
  if (uknom >= 60) return isDark ? "#38bdf8" : "#0284c7";
  if (uknom >= 10) return isDark ? "#34d399" : "#059669";
  return isDark ? "#c084fc" : "#7c3aed";
}

function renderPowerFactorySingleLineSvg(opts: {
  model: PowerFactoryModel | null;
  sourceCode: string;
  theme: "dark" | "light";
}): string {
  const { model, sourceCode, theme } = opts;
  if (!model) return "";

  const terminals = Array.from(model.terminals.values());
  const lines = Array.from(model.lines.values());
  const trafos = Array.from(model.transformers2w.values());
  const generators = Array.from(model.generators.values());
  const staticGens = Array.from(model.staticGenerators.values());
  const loads = Array.from(model.loads.values());

  if (terminals.length === 0 && lines.length === 0 && generators.length === 0 && loads.length === 0) {
    return "";
  }

  const isDark = theme === "dark";
  const pal = {
    bg: isDark ? "#0b0f19" : "#f8fafc",
    grid: isDark ? "rgba(148,163,184,0.08)" : "rgba(15,23,42,0.06)",
    headerText: isDark ? "#f1f5f9" : "#0f172a",
    text: isDark ? "#e2e8f0" : "#1e293b",
    muted: isDark ? "#94a3b8" : "#64748b",
    cardBg: isDark ? "#131b2e" : "#ffffff",
    lineStroke: isDark ? "#60a5fa" : "#2563eb",
    outServStroke: isDark ? "#64748b" : "#94a3b8",
    trafoStroke: isDark ? "#fbbf24" : "#d97706",
    genStroke: isDark ? "#34d399" : "#059669",
    genFill: isDark ? "#064e3b" : "#ecfdf5",
    loadStroke: isDark ? "#fb7185" : "#e11d48",
    loadFill: isDark ? "#4c0519" : "#fff1f2",
    labelBg: isDark ? "rgba(11,15,25,0.88)" : "rgba(248,250,252,0.92)",
  };

  const findLine = buildLineFinder(sourceCode);
  const byId = new Map<string, ElmTerm>(terminals.map((t) => [t.id, t]));
  const byName = new Map<string, ElmTerm>(terminals.map((t) => [t.loc_name, t]));

  // Check if terminals have usable explicit coordinates (from ElmTerm.x/y or SetDesktop IntGrf)
  const grfPos = new Map<string, { x: number; y: number }>();
  for (const desk of model.diagrams.values()) {
    for (const g of desk.graphics) {
      grfPos.set(g.elementId, { x: g.x, y: g.y });
    }
  }

  const rawCoords = terminals.map((t) => {
    const grf = grfPos.get(t.id);
    const x = t.x ?? grf?.x;
    const y = t.y ?? grf?.y;
    return { id: t.id, x, y };
  });

  const validCoords = rawCoords.filter((c) => typeof c.x === "number" && typeof c.y === "number") as Array<{
    id: string;
    x: number;
    y: number;
  }>;

  const xs = validCoords.map((c) => c.x);
  const ys = validCoords.map((c) => c.y);
  const spanX = xs.length > 1 ? Math.max(...xs) - Math.min(...xs) : 0;
  const spanY = ys.length > 1 ? Math.max(...ys) - Math.min(...ys) : 0;
  const hasExplicitLayout = validCoords.length === terminals.length && (spanX > 1e-3 || spanY > 1e-3);

  const busPos = new Map<string, { x: number; y: number }>();

  if (hasExplicitLayout && terminals.length > 0) {
    const minX = Math.min(...xs);
    const minY = Math.min(...ys);
    const targetW = Math.max(640, terminals.length * 140);
    const targetH = Math.max(360, Math.ceil(Math.sqrt(terminals.length)) * 180);
    for (const c of validCoords) {
      const nx = spanX > 1e-3 ? 130 + ((c.x - minX) / spanX) * (targetW - 260) : targetW / 2;
      const ny = spanY > 1e-3 ? 150 + ((c.y - minY) / spanY) * (targetH - 280) : targetH / 2;
      busPos.set(c.id, { x: nx, y: ny });
    }
  } else if (terminals.length > 0) {
    // BFS layered layout seeded from generator buses (or highest-voltage / first terminal)
    const adj = new Map<string, Set<string>>();
    for (const t of terminals) adj.set(t.id, new Set());
    for (const l of lines) {
      const b1 = resolveBusId(l.bus1Id, terminals, byId, byName);
      const b2 = resolveBusId(l.bus2Id, terminals, byId, byName);
      if (b1 && b2 && b1 !== b2) {
        adj.get(b1)?.add(b2);
        adj.get(b2)?.add(b1);
      }
    }
    for (const tr of trafos) {
      const b1 = resolveBusId(tr.bushvId, terminals, byId, byName);
      const b2 = resolveBusId(tr.buslvId, terminals, byId, byName);
      if (b1 && b2 && b1 !== b2) {
        adj.get(b1)?.add(b2);
        adj.get(b2)?.add(b1);
      }
    }

    const genBuses = new Set<string>();
    for (const g of generators) {
      const b = resolveBusId(g.bus1Id, terminals, byId, byName);
      if (b) genBuses.add(b);
    }

    const levelOf = new Map<string, number>();
    const queue: string[] = [];
    const seeds = genBuses.size > 0 ? Array.from(genBuses) : [terminals[0]!.id];
    for (const s of seeds) {
      if (!levelOf.has(s)) {
        levelOf.set(s, 0);
        queue.push(s);
      }
    }

    let head = 0;
    while (head < queue.length) {
      const cur = queue[head++]!;
      const lvl = levelOf.get(cur) ?? 0;
      for (const nb of adj.get(cur) ?? []) {
        if (!levelOf.has(nb)) {
          levelOf.set(nb, lvl + 1);
          queue.push(nb);
        }
      }
    }

    // Disconnected buses
    let maxLvl = Math.max(0, ...Array.from(levelOf.values()));
    for (const t of terminals) {
      if (!levelOf.has(t.id)) {
        levelOf.set(t.id, maxLvl);
        if (terminals.length > 4) maxLvl++;
      }
    }

    const byLevel = new Map<number, ElmTerm[]>();
    for (const t of terminals) {
      const lvl = levelOf.get(t.id) ?? 0;
      const list = byLevel.get(lvl) ?? [];
      list.push(t);
      byLevel.set(lvl, list);
    }

    const sortedLevels = Array.from(byLevel.keys()).sort((a, b) => a - b);
    const colSpacing = 220;
    const rowSpacing = 200;
    const maxPerCol = Math.max(1, ...sortedLevels.map((l) => byLevel.get(l)!.length));
    const totalGridH = Math.max(1, maxPerCol - 1) * rowSpacing;

    sortedLevels.forEach((lvl, colIdx) => {
      const group = byLevel.get(lvl)!;
      const groupH = Math.max(0, group.length - 1) * rowSpacing;
      const yOffset = 155 + (totalGridH - groupH) / 2;
      group.forEach((t, rowIdx) => {
        busPos.set(t.id, {
          x: 135 + colIdx * colSpacing,
          y: yOffset + rowIdx * rowSpacing,
        });
      });
    });
  }

  // Compute bounding box
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of busPos.values()) {
    minX = Math.min(minX, p.x - 110);
    maxX = Math.max(maxX, p.x + 110);
    minY = Math.min(minY, p.y - 120);
    maxY = Math.max(maxY, p.y + 120);
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 760;
    maxY = 440;
  }

  const padX = 24;
  const headerH = 64;
  const viewX = minX - padX;
  const viewY = minY - headerH;
  const width = Math.max(760, maxX - minX + padX * 2);
  const height = Math.max(420, maxY - minY + headerH + 24);

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewX} ${viewY} ${width} ${height}" width="${width}" height="${height}" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;">`,
  );
  parts.push(`<defs>`);
  parts.push(
    `  <pattern id="pf-grid" width="24" height="24" patternUnits="userSpaceOnUse"><path d="M 24 0 L 0 0 0 24" fill="none" stroke="${pal.grid}" stroke-width="1"/></pattern>`,
  );
  parts.push(`</defs>`);
  parts.push(`<rect x="${viewX}" y="${viewY}" width="${width}" height="${height}" fill="${pal.bg}" />`);
  parts.push(`<rect x="${viewX}" y="${viewY}" width="${width}" height="${height}" fill="url(#pf-grid)" />`);

  // Header & Legend
  const titleText = model.name ? `${model.name} — Single-Line Grid` : "PowerFactory Single-Line Grid";
  parts.push(
    `<text x="${viewX + 24}" y="${viewY + 30}" fill="${pal.headerText}" font-size="15" font-weight="700">${escXml(titleText)}</text>`,
  );
  parts.push(
    `<text x="${viewX + 24}" y="${viewY + 48}" fill="${pal.muted}" font-size="11.5">${terminals.length} ElmTerm · ${lines.length} ElmLne · ${generators.length} ElmSym · ${loads.length} ElmLod</text>`,
  );

  const legend = [
    { label: "ElmTerm", color: isDark ? "#38bdf8" : "#0284c7" },
    { label: "ElmLne", color: pal.lineStroke },
    { label: "ElmSym", color: pal.genStroke },
    { label: "ElmLod", color: pal.loadStroke },
  ];
  let lx = viewX + width - 24;
  for (let i = legend.length - 1; i >= 0; i--) {
    const item = legend[i]!;
    const itemW = item.label.length * 6.6 + 20;
    lx -= itemW;
    parts.push(`<rect x="${lx}" y="${viewY + 20}" width="10" height="10" rx="2" fill="${item.color}" />`);
    parts.push(
      `<text x="${lx + 14}" y="${viewY + 29}" fill="${pal.muted}" font-size="11">${escXml(item.label)}</text>`,
    );
    lx -= 10;
  }

  // Group parallel branches between same terminal pairs
  const pairCounts = new Map<string, number>();
  const pairIndex = new Map<string, number>();
  for (const l of lines) {
    const b1 = resolveBusId(l.bus1Id, terminals, byId, byName);
    const b2 = resolveBusId(l.bus2Id, terminals, byId, byName);
    if (!b1 || !b2) continue;
    const key = b1 < b2 ? `${b1}::${b2}` : `${b2}::${b1}`;
    pairCounts.set(key, (pairCounts.get(key) ?? 0) + 1);
  }

  // Render ElmLne transmission lines
  for (const l of lines) {
    const b1 = resolveBusId(l.bus1Id, terminals, byId, byName);
    const b2 = resolveBusId(l.bus2Id, terminals, byId, byName);
    const p1 = b1 ? busPos.get(b1) : undefined;
    const p2 = b2 ? busPos.get(b2) : undefined;
    if (!p1 || !p2) continue;

    const key = b1! < b2! ? `${b1}::${b2}` : `${b2}::${b1}`;
    const totalParallel = pairCounts.get(key) ?? 1;
    const idx = pairIndex.get(key) ?? 0;
    pairIndex.set(key, idx + 1);

    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    const curveOffset = totalParallel > 1 ? (idx - (totalParallel - 1) / 2) * 34 : 0;

    const cx = (p1.x + p2.x) / 2 + nx * curveOffset;
    const cy = (p1.y + p2.y) / 2 + ny * curveOffset;
    const stroke = l.outserv ? pal.outServStroke : pal.lineStroke;
    const dash = l.outserv ? ` stroke-dasharray="5 4"` : "";
    const lineNo = findLine(l.loc_name, l.id);
    const lineAttr = lineNo ? ` data-line="${lineNo}"` : "";

    parts.push(
      `<g data-edge="${escXml(l.id)}" data-entity-id="${escXml(l.loc_name || l.id)}" data-entity-kind="line"${lineAttr} style="cursor:${lineNo ? "pointer" : "default"};">`,
    );
    parts.push(
      `  <path d="M ${p1.x} ${p1.y} Q ${cx} ${cy} ${p2.x} ${p2.y}" fill="none" stroke="${stroke}" stroke-width="2.2"${dash} />`,
    );
    const lbl = `${trunc(l.loc_name, 14)} · ${l.dline.toFixed(1)} km`;
    const lblW = Math.max(66, lbl.length * 6.2 + 12);
    parts.push(
      `  <rect x="${cx - lblW / 2}" y="${cy - 10}" width="${lblW}" height="18" rx="4" fill="${pal.labelBg}" stroke="${stroke}" stroke-opacity="0.45" stroke-width="0.8" />`,
    );
    parts.push(
      `  <text x="${cx}" y="${cy + 3}" text-anchor="middle" fill="${pal.text}" font-size="10" font-family="ui-monospace, monospace">${escXml(lbl)}</text>`,
    );
    parts.push(`</g>`);
  }

  // Render ElmTr2 2-winding transformers (if present)
  for (const tr of trafos) {
    const b1 = resolveBusId(tr.bushvId, terminals, byId, byName);
    const b2 = resolveBusId(tr.buslvId, terminals, byId, byName);
    const p1 = b1 ? busPos.get(b1) : undefined;
    const p2 = b2 ? busPos.get(b2) : undefined;
    if (!p1 || !p2) continue;

    const mx = (p1.x + p2.x) / 2;
    const my = (p1.y + p2.y) / 2;
    const dx = p2.x - p1.x;
    const dy = p2.y - p1.y;
    const len = Math.hypot(dx, dy) || 1;
    const ux = dx / len;
    const uy = dy / len;
    const lineNo = findLine(tr.loc_name, tr.id);
    const lineAttr = lineNo ? ` data-line="${lineNo}"` : "";

    parts.push(
      `<g data-entity-id="${escXml(tr.loc_name || tr.id)}" data-entity-kind="transformer"${lineAttr} style="cursor:${lineNo ? "pointer" : "default"};">`,
    );
    parts.push(
      `  <line x1="${p1.x}" y1="${p1.y}" x2="${p2.x}" y2="${p2.y}" stroke="${pal.trafoStroke}" stroke-width="2" />`,
    );
    parts.push(
      `  <circle cx="${mx - ux * 6}" cy="${my - uy * 6}" r="9" fill="${pal.bg}" stroke="${pal.trafoStroke}" stroke-width="1.8" />`,
    );
    parts.push(
      `  <circle cx="${mx + ux * 6}" cy="${my + uy * 6}" r="9" fill="none" stroke="${pal.trafoStroke}" stroke-width="1.8" />`,
    );
    parts.push(
      `  <text x="${mx}" y="${my - 15}" text-anchor="middle" fill="${pal.trafoStroke}" font-size="10" font-weight="600">${escXml(trunc(tr.loc_name, 16))}</text>`,
    );
    parts.push(`</g>`);
  }

  // Group generators & loads by busbar so multiple attachments fan out cleanly
  const gensByBus = new Map<string, Array<{ id: string; name: string; pMw: number; outserv?: boolean | undefined }>>();
  for (const g of generators) {
    const b = resolveBusId(g.bus1Id, terminals, byId, byName);
    if (!b) continue;
    const list = gensByBus.get(b) ?? [];
    list.push({ id: g.id, name: g.loc_name, pMw: g.pgini, outserv: g.outserv });
    gensByBus.set(b, list);
  }
  for (const sg of staticGens) {
    const b = resolveBusId(sg.bus1Id, terminals, byId, byName);
    if (!b) continue;
    const list = gensByBus.get(b) ?? [];
    list.push({ id: sg.id, name: sg.loc_name, pMw: sg.pgini, outserv: sg.outserv });
    gensByBus.set(b, list);
  }

  const loadsByBus = new Map<string, ElmLod[]>();
  for (const ld of loads) {
    const b = resolveBusId(ld.bus1Id, terminals, byId, byName);
    if (!b) continue;
    const list = loadsByBus.get(b) ?? [];
    list.push(ld);
    loadsByBus.set(b, list);
  }

  // Render generators attached above each busbar
  for (const [bId, genList] of gensByBus.entries()) {
    const bp = busPos.get(bId);
    if (!bp) continue;
    genList.forEach((g, idx) => {
      const gx = bp.x + (idx - (genList.length - 1) / 2) * 56;
      const gy = bp.y - 44;
      const stroke = g.outserv ? pal.outServStroke : pal.genStroke;
      const lineNo = findLine(g.name, g.id);
      const lineAttr = lineNo ? ` data-line="${lineNo}"` : "";
      parts.push(
        `<g data-entity-id="${escXml(g.name || g.id)}" data-entity-kind="generator"${lineAttr} style="cursor:${lineNo ? "pointer" : "default"};">`,
      );
      parts.push(`  <line x1="${gx}" y1="${bp.y}" x2="${gx}" y2="${gy + 14}" stroke="${stroke}" stroke-width="1.8" />`);
      parts.push(`  <circle cx="${gx}" cy="${gy}" r="14" fill="${pal.genFill}" stroke="${stroke}" stroke-width="2" />`);
      parts.push(
        `  <path d="M ${gx - 7} ${gy} Q ${gx - 3.5} ${gy - 7} ${gx} ${gy} T ${gx + 7} ${gy}" fill="none" stroke="${stroke}" stroke-width="1.8" />`,
      );
      parts.push(
        `  <text x="${gx}" y="${gy - 28}" text-anchor="middle" fill="${pal.text}" font-size="10.5" font-weight="600">${escXml(trunc(g.name, 14))}</text>`,
      );
      parts.push(
        `  <text x="${gx}" y="${gy - 17}" text-anchor="middle" fill="${stroke}" font-size="9.5" font-family="ui-monospace, monospace">${g.pMw.toFixed(1)} MW</text>`,
      );
      parts.push(`</g>`);
    });
  }

  // Render loads attached below each busbar
  for (const [bId, loadList] of loadsByBus.entries()) {
    const bp = busPos.get(bId);
    if (!bp) continue;
    loadList.forEach((ld, idx) => {
      const lxPos = bp.x + (idx - (loadList.length - 1) / 2) * 56;
      const lyTop = bp.y + 34;
      const stroke = ld.outserv ? pal.outServStroke : pal.loadStroke;
      const lineNo = findLine(ld.loc_name, ld.id);
      const lineAttr = lineNo ? ` data-line="${lineNo}"` : "";
      parts.push(
        `<g data-entity-id="${escXml(ld.loc_name || ld.id)}" data-entity-kind="load"${lineAttr} style="cursor:${lineNo ? "pointer" : "default"};">`,
      );
      parts.push(
        `  <line x1="${lxPos}" y1="${bp.y}" x2="${lxPos}" y2="${lyTop}" stroke="${stroke}" stroke-width="1.8" />`,
      );
      parts.push(
        `  <polygon points="${lxPos - 9},${lyTop} ${lxPos + 9},${lyTop} ${lxPos},${lyTop + 15}" fill="${pal.loadFill}" stroke="${stroke}" stroke-width="1.8" />`,
      );
      parts.push(
        `  <text x="${lxPos}" y="${lyTop + 28}" text-anchor="middle" fill="${pal.text}" font-size="10.5" font-weight="600">${escXml(trunc(ld.loc_name, 14))}</text>`,
      );
      parts.push(
        `  <text x="${lxPos}" y="${lyTop + 40}" text-anchor="middle" fill="${stroke}" font-size="9.5" font-family="ui-monospace, monospace">${ld.plini.toFixed(1)} MW</text>`,
      );
      parts.push(`</g>`);
    });
  }

  // Render ElmTerm busbars on top
  const busHalfW = 46;
  for (const t of terminals) {
    const p = busPos.get(t.id);
    if (!p) continue;
    const stroke = kvStrokeColor(t.uknom, isDark);
    const lineNo = findLine(t.loc_name, t.id);
    const lineAttr = lineNo ? ` data-line="${lineNo}"` : "";
    const kvLabel = `${t.uknom.toFixed(t.uknom % 1 === 0 ? 0 : 1)} kV`;
    parts.push(
      `<g data-bus="${escXml(t.id)}" data-entity-id="${escXml(t.loc_name || t.id)}" data-entity-kind="bus"${lineAttr} style="cursor:${lineNo ? "pointer" : "default"};">`,
    );
    parts.push(
      `  <rect x="${p.x - busHalfW}" y="${p.y - 4}" width="${busHalfW * 2}" height="8" rx="3" fill="${stroke}" />`,
    );
    parts.push(
      `  <rect x="${p.x - 44}" y="${p.y + 8}" width="88" height="20" rx="4" fill="${pal.cardBg}" stroke="${stroke}" stroke-opacity="0.55" stroke-width="1" />`,
    );
    parts.push(
      `  <text x="${p.x}" y="${p.y + 21}" text-anchor="middle" fill="${pal.text}" font-size="10.5" font-weight="700">${escXml(trunc(t.loc_name, 13))}</text>`,
    );
    parts.push(
      `  <text x="${p.x + busHalfW + 6}" y="${p.y + 3.5}" fill="${stroke}" font-size="10" font-weight="700" font-family="ui-monospace, monospace">${escXml(kvLabel)}</text>`,
    );
    parts.push(`</g>`);
  }

  parts.push(`</svg>`);
  return parts.join("\n");
}

export const PowerFactoryPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  isFullScreen,
  host,
}) => {
  const isInspectorMode = mode === "inspector";
  const [tab, setTab] = useState<PfTab>(() => (isInspectorMode ? "terminals" : "diagram"));
  const effectiveTab: PfTab = isInspectorMode && tab === "diagram" ? "terminals" : tab;
  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"dark" | "light" | null>(null);
  const canvasTheme = canvasThemeOverride ?? colorMode;

  const { model, error } = useMemo(() => {
    try {
      return { model: parsePowerFactoryText(code || ""), error: null as string | null };
    } catch (e) {
      return { model: null, error: e instanceof Error ? e.message : String(e) };
    }
  }, [code]);

  const terminals = useMemo(() => (model ? Array.from(model.terminals.values()) : []), [model]);
  const lines = useMemo(() => (model ? Array.from(model.lines.values()) : []), [model]);
  const generators = useMemo(() => (model ? Array.from(model.generators.values()) : []), [model]);
  const loads = useMemo(() => (model ? Array.from(model.loads.values()) : []), [model]);
  const machines = useMemo<PfMachineRow[]>(
    () => [
      ...generators.map((g) => ({ id: g.id, kind: "ElmSym" as const, name: g.loc_name })),
      ...loads.map((ld) => ({ id: ld.id, kind: "ElmLod" as const, name: ld.loc_name })),
    ],
    [generators, loads],
  );

  const diagramSvg = useMemo(
    () =>
      renderPowerFactorySingleLineSvg({
        model,
        sourceCode: code || "",
        theme: canvasTheme,
      }),
    [model, code, canvasTheme],
  );

  const title = model?.name ? `PowerFactory: ${model.name}` : "DIgSILENT PowerFactory Grid";

  const terminalColumns = useMemo<PanelDataGridColumn<ElmTerm>[]>(
    () => [
      { key: "loc_name", label: "Name", sortable: true, sortValue: (t) => t.loc_name, render: (t) => t.loc_name },
      {
        key: "uknom",
        label: "Nominal kV",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (t) => t.uknom,
        render: (t) => `${t.uknom.toFixed(2)} kV`,
      },
      {
        key: "id",
        label: "ID",
        mono: true,
        sortable: true,
        sortValue: (t) => t.id,
        render: (t) => <span style={{ opacity: 0.7 }}>{t.id}</span>,
      },
    ],
    [],
  );

  const lineColumns = useMemo<PanelDataGridColumn<ElmLne>[]>(
    () => [
      { key: "loc_name", label: "Line", sortable: true, sortValue: (l) => l.loc_name, render: (l) => l.loc_name },
      {
        key: "dline",
        label: "Length (km)",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (l) => l.dline,
        render: (l) => `${l.dline.toFixed(3)} km`,
      },
    ],
    [],
  );

  const machineColumns = useMemo<PanelDataGridColumn<PfMachineRow>[]>(
    () => [
      { key: "kind", label: "Kind", mono: true, sortable: true, sortValue: (m) => m.kind, render: (m) => m.kind },
      { key: "name", label: "Name", sortable: true, sortValue: (m) => m.name, render: (m) => m.name },
    ],
    [],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={`${terminals.length} terminals · ${lines.length} lines · ${generators.length} generators`}
        actions={
          <>
            {effectiveTab === "diagram" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("powerfactory-single-line.svg", diagramSvg, "image/svg+xml")}
                disabled={!diagramSvg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "powerfactory", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />
      {error && (
        <div role="alert" style={{ color: "var(--ms-status-fail-fg, #e11d48)", fontSize: 12, padding: 8 }}>
          Parse error: {error}
        </div>
      )}
      <PanelKpiStrip
        items={[
          { label: "Terminals", value: terminals.length },
          { label: "Lines", value: lines.length },
          { label: "Generators", value: generators.length },
          { label: "Loads", value: loads.length },
        ]}
      />
      <PanelTabBar
        activeTab={effectiveTab}
        onSelect={(id) => setTab(id as PfTab)}
        tabs={
          isInspectorMode
            ? [
                { id: "terminals", label: `Terminals (${terminals.length})` },
                { id: "lines", label: `Lines (${lines.length})` },
                { id: "machines", label: `Generators & Loads (${machines.length})` },
              ]
            : [
                { id: "diagram", label: "Single-Line Grid" },
                { id: "terminals", label: `Terminals (${terminals.length})` },
                { id: "lines", label: `Lines (${lines.length})` },
                { id: "machines", label: `Generators & Loads (${machines.length})` },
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
          emptyMessage="No ElmTerm busbars or grid elements parsed in this PowerFactory network."
        />
      )}
      {effectiveTab === "terminals" && (
        <PanelDataGrid
          rows={terminals}
          columns={terminalColumns}
          rowKey={(t) => t.id}
          searchPlaceholder="Filter terminals by name, kV, or ID…"
          emptyMessage="No ElmTerm busbars parsed in this PowerFactory network."
        />
      )}
      {effectiveTab === "lines" && (
        <PanelDataGrid
          rows={lines}
          columns={lineColumns}
          rowKey={(l) => l.id}
          searchPlaceholder="Filter transmission lines by name…"
          emptyMessage="No ElmLne transmission lines parsed."
        />
      )}
      {effectiveTab === "machines" && (
        <PanelDataGrid
          rows={machines}
          columns={machineColumns}
          rowKey={(m, idx) => `${m.kind}-${m.id}-${idx}`}
          searchPlaceholder="Filter generators & loads by kind or name…"
          emptyMessage="No ElmSym generators or ElmLod loads parsed."
        />
      )}
    </PanelShell>
  );
};

export default PowerFactoryPanel;
