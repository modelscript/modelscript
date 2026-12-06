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
import { extractBaseBusName, parseOpenDss } from "../parser/opendss-parser.js";
import type { DssDeck } from "../types.js";

interface DssElementRow {
  cls: string;
  name: string;
  params: string;
  line: number;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function getPhaseStroke(phases: number, isDark: boolean): string {
  if (phases >= 3) return isDark ? "#38bdf8" : "#0284c7";
  if (phases === 2) return isDark ? "#fb923c" : "#ea580c";
  return isDark ? "#c084fc" : "#9333ea";
}

function renderOpenDssFeederSvg(deck: DssDeck, theme: "dark" | "light"): string {
  const isDark = theme === "dark";
  const bg = isDark ? "#0b0f19" : "#f8fafc";
  const cardBg = isDark ? "#111827" : "#ffffff";
  const textPrimary = isDark ? "#f8fafc" : "#0f172a";
  const textMuted = isDark ? "#94a3b8" : "#64748b";
  const busFill = isDark ? "#e2e8f0" : "#0f172a";
  const busStroke = isDark ? "#38bdf8" : "#0284c7";
  const sourceColor = isDark ? "#f43f5e" : "#dc2626";
  const xfmrColor = isDark ? "#fbbf24" : "#d97706";
  const loadColor = isDark ? "#60a5fa" : "#2563eb";
  const pvColor = isDark ? "#34d399" : "#059669";
  const genColor = isDark ? "#2dd4bf" : "#0d9488";
  const storageColor = isDark ? "#a78bfa" : "#7c3aed";
  const capColor = isDark ? "#f472b6" : "#db2777";

  const busOrder: string[] = [];
  const busSet = new Set<string>();
  const registerBus = (raw?: string): string | undefined => {
    if (!raw) return undefined;
    const base = extractBaseBusName(raw);
    if (!base) return undefined;
    if (!busSet.has(base)) {
      busSet.add(base);
      busOrder.push(base);
    }
    return base;
  };

  const circuitBus = deck.circuit ? registerBus(deck.circuit.bus1) : undefined;
  const lineEdges = Array.from(deck.lines.values()).map((l) => ({
    line: l,
    b1: registerBus(l.bus1),
    b2: registerBus(l.bus2),
  }));
  const xfmrEdges = Array.from(deck.transformers.values()).map((t) => ({
    xfmr: t,
    buses: t.buses.map((b) => registerBus(b)).filter((b): b is string => Boolean(b)),
  }));

  interface BusAttachment {
    kind: "Load" | "PV" | "Gen" | "Storage" | "Cap";
    name: string;
    detail: string;
    line: number;
    color: string;
  }
  const attachmentsByBus = new Map<string, BusAttachment[]>();
  const pushAttachment = (rawBus: string, att: BusAttachment) => {
    const b = registerBus(rawBus);
    if (!b) return;
    const arr = attachmentsByBus.get(b) ?? [];
    arr.push(att);
    attachmentsByBus.set(b, arr);
  };

  for (const l of deck.loads.values()) {
    pushAttachment(l.bus1, {
      kind: "Load",
      name: l.name,
      detail: `${l.kw} kW`,
      line: l.range.startLine,
      color: loadColor,
    });
  }
  for (const p of deck.pvSystems.values()) {
    pushAttachment(p.bus1, {
      kind: "PV",
      name: p.name,
      detail: `${p.pmpp || p.kva} kW`,
      line: p.range.startLine,
      color: pvColor,
    });
  }
  for (const g of deck.generators.values()) {
    pushAttachment(g.bus1, {
      kind: "Gen",
      name: g.name,
      detail: `${g.kw} kW`,
      line: g.range.startLine,
      color: genColor,
    });
  }
  for (const s of deck.storages.values()) {
    pushAttachment(s.bus1, {
      kind: "Storage",
      name: s.name,
      detail: `${s.kwRated} kW`,
      line: s.range.startLine,
      color: storageColor,
    });
  }
  for (const c of deck.capacitors.values()) {
    pushAttachment(c.bus1, {
      kind: "Cap",
      name: c.name,
      detail: `${c.kvar} kvar`,
      line: c.range.startLine,
      color: capColor,
    });
  }

  if (busOrder.length === 0) return "";

  // BFS radial topology layout
  const adj = new Map<string, Set<string>>();
  for (const b of busOrder) adj.set(b, new Set());
  for (const le of lineEdges) {
    if (le.b1 && le.b2) {
      adj.get(le.b1)!.add(le.b2);
      adj.get(le.b2)!.add(le.b1);
    }
  }
  for (const xe of xfmrEdges) {
    for (let i = 1; i < xe.buses.length; i++) {
      const b0 = xe.buses[0]!;
      const bi = xe.buses[i]!;
      adj.get(b0)!.add(bi);
      adj.get(bi)!.add(b0);
    }
  }

  const depthMap = new Map<string, number>();
  const rootBus = circuitBus ?? busOrder[0]!;
  const queue: string[] = [rootBus];
  depthMap.set(rootBus, 0);
  while (queue.length > 0) {
    const curr = queue.shift()!;
    const d = depthMap.get(curr)!;
    for (const next of adj.get(curr) ?? []) {
      if (!depthMap.has(next)) {
        depthMap.set(next, d + 1);
        queue.push(next);
      }
    }
  }
  for (const b of busOrder) {
    if (!depthMap.has(b)) {
      const maxD = depthMap.size > 0 ? Math.max(...depthMap.values()) : 0;
      depthMap.set(b, maxD + 1);
    }
  }

  const levels = new Map<number, string[]>();
  for (const b of busOrder) {
    const d = depthMap.get(b) ?? 0;
    const arr = levels.get(d) ?? [];
    arr.push(b);
    levels.set(d, arr);
  }

  const sortedDepths = Array.from(levels.keys()).sort((a, b) => a - b);
  const colGap = 210;
  const padLeft = circuitBus ? 140 : 72;
  const padRight = 96;
  const padTop = 78;
  const padBottom = 72;
  const busH = 48;
  const busW = 8;

  // Determine vertical spacing per bus considering attachments below it
  const busHeightFootprint = (b: string) => {
    const atts = attachmentsByBus.get(b) ?? [];
    return busH + 36 + Math.min(atts.length, 4) * 30;
  };
  const colHeights = sortedDepths.map((d) =>
    levels.get(d)!.reduce((acc, b, idx) => acc + busHeightFootprint(b) + (idx > 0 ? 34 : 0), 0),
  );
  const contentH = Math.max(220, ...colHeights);
  const svgW = Math.max(760, padLeft + Math.max(0, sortedDepths.length - 1) * colGap + padRight);
  const svgH = Math.max(360, padTop + contentH + padBottom);

  const busCoords = new Map<string, { x: number; y: number; cx: number; cy: number }>();
  sortedDepths.forEach((d, colIdx) => {
    const list = levels.get(d)!;
    const thisColH = list.reduce((acc, b, idx) => acc + busHeightFootprint(b) + (idx > 0 ? 34 : 0), 0);
    let currY = padTop + (contentH - thisColH) / 2;
    const x = padLeft + colIdx * colGap;
    for (const b of list) {
      busCoords.set(b, { x, y: currY, cx: x + busW / 2, cy: currY + busH / 2 });
      currY += busHeightFootprint(b) + 34;
    }
  });

  // Track parallel edges between same bus pairs
  const pairCounts = new Map<string, number>();
  const pairIdx = new Map<string, number>();
  const incPair = (a: string, b: string) => {
    const k = a < b ? `${a}::${b}` : `${b}::${a}`;
    pairCounts.set(k, (pairCounts.get(k) ?? 0) + 1);
  };
  for (const le of lineEdges) if (le.b1 && le.b2) incPair(le.b1, le.b2);
  for (const xe of xfmrEdges) {
    for (let i = 1; i < xe.buses.length; i++) incPair(xe.buses[0]!, xe.buses[i]!);
  }
  const nextOffset = (a: string, b: string) => {
    const k = a < b ? `${a}::${b}` : `${b}::${a}`;
    const total = pairCounts.get(k) ?? 1;
    const idx = pairIdx.get(k) ?? 0;
    pairIdx.set(k, idx + 1);
    return total === 1 ? 0 : (idx - (total - 1) / 2) * 32;
  };

  // Source / Circuit glyph
  let sourceSvg = "";
  if (deck.circuit && circuitBus && busCoords.has(circuitBus)) {
    const bc = busCoords.get(circuitBus)!;
    const sx = bc.x - 74;
    const sy = bc.cy;
    const c = deck.circuit;
    sourceSvg = `<g data-entity-id="circuit_${escapeXml(c.name)}" data-entity-kind="circuit" data-line="${c.range.startLine}" style="cursor:pointer;">
      <title>Circuit ${escapeXml(c.name)} · ${c.baseKv} kV · ${c.pu} pu · ${c.phases}Φ</title>
      <line x1="${sx + 20}" y1="${sy}" x2="${bc.x}" y2="${bc.cy}" stroke="${sourceColor}" stroke-width="2.5" />
      <circle cx="${sx}" cy="${sy}" r="20" fill="${cardBg}" stroke="${sourceColor}" stroke-width="2.2" />
      <path d="M ${sx - 9} ${sy} Q ${sx - 4.5} ${sy - 7}, ${sx} ${sy} T ${sx + 9} ${sy}" fill="none" stroke="${sourceColor}" stroke-width="1.8" />
      <text x="${sx}" y="${sy - 26}" text-anchor="middle" font-family="Inter, system-ui, sans-serif" font-size="10.5" font-weight="700" fill="${textPrimary}">${escapeXml(c.name)}</text>
      <text x="${sx}" y="${sy + 33}" text-anchor="middle" font-family="ui-monospace, monospace" font-size="9" fill="${textMuted}">${c.baseKv} kV (${c.pu} pu)</text>
    </g>`;
  }

  // Lines SVG
  const linesSvg = lineEdges
    .map(({ line, b1, b2 }) => {
      if (!b1 || !b2 || !busCoords.has(b1) || !busCoords.has(b2)) return "";
      const c1 = busCoords.get(b1)!;
      const c2 = busCoords.get(b2)!;
      const off = nextOffset(b1, b2);
      const ctrlX = (c1.cx + c2.cx) / 2;
      const ctrlY = (c1.cy + c2.cy) / 2 + off;
      const midX = 0.25 * c1.cx + 0.5 * ctrlX + 0.25 * c2.cx;
      const midY = 0.25 * c1.cy + 0.5 * ctrlY + 0.25 * c2.cy;
      const stroke = getPhaseStroke(line.phases, isDark);
      const sw = line.phases >= 3 ? 2.8 : line.phases === 2 ? 2.2 : 1.7;
      const unitStr = line.units ? ` ${line.units}` : "";
      const label = `${line.name} (${line.length}${unitStr})`;
      return `<g data-entity-id="line_${escapeXml(line.name)}" data-entity-kind="line" data-line="${line.range.startLine}" style="cursor:pointer;">
        <title>Line ${escapeXml(line.name)}: ${escapeXml(b1)} → ${escapeXml(b2)} · ${line.phases}Φ · length=${line.length}${escapeXml(unitStr)}</title>
        <path d="M ${c1.cx.toFixed(1)} ${c1.cy.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${c2.cx.toFixed(1)} ${c2.cy.toFixed(1)}" fill="none" stroke="${stroke}" stroke-width="${sw}" stroke-linecap="round" />
        <rect x="${(midX - Math.max(46, label.length * 3.1)).toFixed(1)}" y="${(midY - 17).toFixed(1)}" width="${Math.max(92, label.length * 6.2).toFixed(1)}" height="14" rx="3" fill="${bg}" fill-opacity="0.88" />
        <text x="${midX.toFixed(1)}" y="${(midY - 7).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, monospace" font-size="9" font-weight="600" fill="${stroke}">${escapeXml(label)}</text>
      </g>`;
    })
    .join("\n");

  // Transformers SVG (two-winding overlapping circles)
  const xfmrsSvg = xfmrEdges
    .map(({ xfmr, buses }) => {
      if (buses.length < 2) return "";
      const b0 = buses[0]!;
      return buses
        .slice(1)
        .map((bi, idx) => {
          const c1 = busCoords.get(b0);
          const c2 = busCoords.get(bi);
          if (!c1 || !c2) return "";
          const off = nextOffset(b0, bi);
          const ctrlX = (c1.cx + c2.cx) / 2;
          const ctrlY = (c1.cy + c2.cy) / 2 + off;
          const mx = 0.25 * c1.cx + 0.5 * ctrlX + 0.25 * c2.cx;
          const my = 0.25 * c1.cy + 0.5 * ctrlY + 0.25 * c2.cy;
          const kvStr = xfmr.kvs.length > 0 ? `${xfmr.kvs.join("/")} kV` : "";
          return `<g data-entity-id="xfmr_${escapeXml(xfmr.name)}_${idx}" data-entity-kind="transformer" data-line="${xfmr.range.startLine}" style="cursor:pointer;">
            <title>Transformer ${escapeXml(xfmr.name)} (${escapeXml(buses.join(" ↔ "))}) · ${escapeXml(kvStr)} · ${xfmr.kvas.join("/")} kVA</title>
            <path d="M ${c1.cx.toFixed(1)} ${c1.cy.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${c2.cx.toFixed(1)} ${c2.cy.toFixed(1)}" fill="none" stroke="${xfmrColor}" stroke-width="2.2" />
            <circle cx="${(mx - 7).toFixed(1)}" cy="${my.toFixed(1)}" r="10" fill="${cardBg}" stroke="${xfmrColor}" stroke-width="2" />
            <circle cx="${(mx + 7).toFixed(1)}" cy="${my.toFixed(1)}" r="10" fill="${cardBg}" fill-opacity="0.7" stroke="${xfmrColor}" stroke-width="2" />
            <text x="${mx.toFixed(1)}" y="${(my - 15).toFixed(1)}" text-anchor="middle" font-family="Inter, system-ui, sans-serif" font-size="9.5" font-weight="700" fill="${xfmrColor}">${escapeXml(xfmr.name)}</text>
            ${kvStr ? `<text x="${mx.toFixed(1)}" y="${(my + 22).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, monospace" font-size="8.5" fill="${textMuted}">${escapeXml(kvStr)}</text>` : ""}
          </g>`;
        })
        .join("\n");
    })
    .join("\n");

  // Buses + attached Loads / PV / Generators / Storage / Capacitors
  const busesSvg = busOrder
    .map((b) => {
      const c = busCoords.get(b)!;
      const atts = attachmentsByBus.get(b) ?? [];
      const maxShow = 4;
      const shownAtts = atts.slice(0, maxShow);
      const attsSvg = shownAtts
        .map((att, idx) => {
          const ay = c.y + busH + 20 + idx * 30;
          const ax = c.cx;
          const glyph =
            att.kind === "Load"
              ? `<polygon points="${ax - 6},${ay - 4} ${ax + 6},${ay - 4} ${ax},${ay + 7}" fill="${att.color}" />`
              : att.kind === "PV"
                ? `<circle cx="${ax}" cy="${ay}" r="7" fill="${cardBg}" stroke="${att.color}" stroke-width="2" /><text x="${ax}" y="${ay + 3}" text-anchor="middle" font-family="Inter, sans-serif" font-size="7.5" font-weight="700" fill="${att.color}">PV</text>`
                : att.kind === "Gen"
                  ? `<circle cx="${ax}" cy="${ay}" r="7" fill="${cardBg}" stroke="${att.color}" stroke-width="2" /><text x="${ax}" y="${ay + 3}" text-anchor="middle" font-family="Inter, sans-serif" font-size="8" font-weight="700" fill="${att.color}">G</text>`
                  : att.kind === "Storage"
                    ? `<rect x="${ax - 7}" y="${ay - 6}" width="14" height="12" rx="2" fill="${cardBg}" stroke="${att.color}" stroke-width="1.8" /><text x="${ax}" y="${ay + 3}" text-anchor="middle" font-family="Inter, sans-serif" font-size="7" font-weight="700" fill="${att.color}">B</text>`
                    : `<line x1="${ax - 6}" y1="${ay - 2}" x2="${ax + 6}" y2="${ay - 2}" stroke="${att.color}" stroke-width="2" /><line x1="${ax - 6}" y1="${ay + 3}" x2="${ax + 6}" y2="${ay + 3}" stroke="${att.color}" stroke-width="2" />`;

          return `<g data-entity-id="${att.kind.toLowerCase()}_${escapeXml(att.name)}" data-entity-kind="${att.kind.toLowerCase()}" data-line="${att.line}" style="cursor:pointer;">
            <title>${att.kind} ${escapeXml(att.name)} @ ${escapeXml(b)} · ${escapeXml(att.detail)}</title>
            <line x1="${c.cx}" y1="${idx === 0 ? c.y + busH : ay - 22}" x2="${ax}" y2="${ay - 7}" stroke="${att.color}" stroke-width="1.3" stroke-opacity="0.75" />
            ${glyph}
            <text x="${ax + 11}" y="${ay + 3}" font-family="ui-monospace, monospace" font-size="9" fill="${textPrimary}">${escapeXml(att.name)} <tspan fill="${att.color}">(${escapeXml(att.detail)})</tspan></text>
          </g>`;
        })
        .join("\n");

      const moreSvg =
        atts.length > maxShow
          ? `<text x="${c.cx + 10}" y="${c.y + busH + 22 + maxShow * 30}" font-family="Inter, system-ui, sans-serif" font-size="8.5" fill="${textMuted}">+${atts.length - maxShow} more on ${escapeXml(b)}</text>`
          : "";

      return `<g>
        <g data-bus="${escapeXml(b)}" data-entity-id="bus_${escapeXml(b)}" data-entity-kind="bus">
          <title>Bus ${escapeXml(b)} (${atts.length} connected load/DER elements)</title>
          <rect x="${c.x}" y="${c.y}" width="${busW}" height="${busH}" rx="2" fill="${busFill}" stroke="${busStroke}" stroke-width="1.6" />
          <text x="${c.cx}" y="${c.y - 8}" text-anchor="middle" font-family="ui-monospace, monospace" font-size="10.5" font-weight="700" fill="${textPrimary}">${escapeXml(b)}</text>
        </g>
        ${attsSvg}
        ${moreSvg}
      </g>`;
    })
    .join("\n");

  const titleText = deck.circuit?.name ? `Feeder Topology · ${deck.circuit.name}` : "OpenDSS Distribution Feeder SLD";
  const subText = `${busOrder.length} buses · ${lineEdges.length} lines · ${xfmrEdges.length} transformers · ${deck.loads.size} loads · ${deck.pvSystems.size + deck.generators.size + deck.storages.size} DERs`;
  const legY = svgH - 22;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" style="background:${bg};">
  <rect width="100%" height="100%" fill="${bg}" />
  <text x="24" y="28" font-family="Inter, system-ui, sans-serif" font-size="14" font-weight="700" fill="${textPrimary}">${escapeXml(titleText)}</text>
  <text x="24" y="45" font-family="Inter, system-ui, sans-serif" font-size="10.5" fill="${textMuted}">${escapeXml(subText)}</text>
  <g>${linesSvg}</g>
  <g>${xfmrsSvg}</g>
  <g>${sourceSvg}</g>
  <g>${busesSvg}</g>
  <g transform="translate(24, ${legY})" font-family="Inter, system-ui, sans-serif" font-size="9.5" fill="${textMuted}">
    <line x1="0" y1="-4" x2="20" y2="-4" stroke="${getPhaseStroke(3, isDark)}" stroke-width="2.8" />
    <text x="25" y="-1">3Φ Line</text>
    <line x1="76" y1="-4" x2="96" y2="-4" stroke="${getPhaseStroke(2, isDark)}" stroke-width="2.2" />
    <text x="101" y="-1">2Φ Line</text>
    <line x1="152" y1="-4" x2="172" y2="-4" stroke="${getPhaseStroke(1, isDark)}" stroke-width="1.7" />
    <text x="177" y="-1">1Φ Line</text>
    <circle cx="234" cy="-4" r="5" fill="${cardBg}" stroke="${xfmrColor}" stroke-width="1.6" />
    <circle cx="241" cy="-4" r="5" fill="none" stroke="${xfmrColor}" stroke-width="1.6" />
    <text x="251" y="-1">Transformer</text>
    <polygon points="325,-8 335,-8 330,0" fill="${loadColor}" />
    <text x="340" y="-1">Load</text>
    <circle cx="378" cy="-4" r="5" fill="${cardBg}" stroke="${pvColor}" stroke-width="1.6" />
    <text x="388" y="-1">PV / DER</text>
    <rect x="442" y="-9" width="10" height="10" rx="2" fill="${cardBg}" stroke="${storageColor}" stroke-width="1.5" />
    <text x="457" y="-1">Storage</text>
  </g>
</svg>`;
}

function parseDssElements(source: string): {
  circuitName: string;
  elements: DssElementRow[];
  buses: Set<string>;
  deck?: DssDeck | undefined;
  error?: string | undefined;
} {
  if (!source.trim()) {
    return { circuitName: "OpenDSS Feeder", elements: [], buses: new Set<string>() };
  }

  try {
    const deck = parseOpenDss(source);
    const circuitName = deck.circuit?.name || "OpenDSS Feeder";
    const elements: DssElementRow[] = [];
    const buses = new Set<string>();

    const addBus = (raw?: string) => {
      if (!raw) return;
      const base = extractBaseBusName(raw);
      if (base) buses.add(base);
    };

    if (deck.circuit) {
      const c = deck.circuit;
      addBus(c.bus1);
      elements.push({
        cls: "Circuit",
        name: c.name,
        params: `bus1=${c.bus1} basekv=${c.baseKv} pu=${c.pu} phases=${c.phases}`,
        line: c.range.startLine,
      });
    }

    for (const l of deck.lines.values()) {
      addBus(l.bus1);
      addBus(l.bus2);
      const parts = [`bus1=${l.bus1}`, `bus2=${l.bus2}`, `phases=${l.phases}`, `length=${l.length}`];
      if (l.units) parts.push(`units=${l.units}`);
      if (l.lineCode) parts.push(`linecode=${l.lineCode}`);
      if (l.geometry) parts.push(`geometry=${l.geometry}`);
      elements.push({ cls: "Line", name: l.name, params: parts.join(" "), line: l.range.startLine });
    }

    for (const t of deck.transformers.values()) {
      for (const b of t.buses) addBus(b);
      elements.push({
        cls: "Transformer",
        name: t.name,
        params: `phases=${t.phases} windings=${t.windings} buses=[${t.buses.join(", ")}] kvs=[${t.kvs.join(", ")}] kvas=[${t.kvas.join(", ")}]`,
        line: t.range.startLine,
      });
    }

    for (const l of deck.loads.values()) {
      addBus(l.bus1);
      elements.push({
        cls: "Load",
        name: l.name,
        params: `bus1=${l.bus1} phases=${l.phases} kv=${l.kv} kw=${l.kw} kvar=${l.kvar}`,
        line: l.range.startLine,
      });
    }

    for (const p of deck.pvSystems.values()) {
      addBus(p.bus1);
      elements.push({
        cls: "PVSystem",
        name: p.name,
        params: `bus1=${p.bus1} phases=${p.phases} kv=${p.kv} kva=${p.kva} pmpp=${p.pmpp}`,
        line: p.range.startLine,
      });
    }

    for (const g of deck.generators.values()) {
      addBus(g.bus1);
      elements.push({
        cls: "Generator",
        name: g.name,
        params: `bus1=${g.bus1} phases=${g.phases} kv=${g.kv} kw=${g.kw}${g.kvar !== undefined ? ` kvar=${g.kvar}` : ""}`,
        line: g.range.startLine,
      });
    }

    for (const s of deck.storages.values()) {
      addBus(s.bus1);
      elements.push({
        cls: "Storage",
        name: s.name,
        params: `bus1=${s.bus1} phases=${s.phases} kv=${s.kv} kwrated=${s.kwRated} kwhrated=${s.kwhRated}`,
        line: s.range.startLine,
      });
    }

    for (const c of deck.capacitors.values()) {
      addBus(c.bus1);
      elements.push({
        cls: "Capacitor",
        name: c.name,
        params: `bus1=${c.bus1} phases=${c.phases} kv=${c.kv} kvar=${c.kvar}`,
        line: c.range.startLine,
      });
    }

    for (const lc of deck.lineCodes.values()) {
      elements.push({
        cls: "LineCode",
        name: lc.name,
        params: `nphases=${lc.nphases} r1=${lc.r1} x1=${lc.x1}`,
        line: lc.range.startLine,
      });
    }

    for (const lg of deck.lineGeometries.values()) {
      elements.push({
        cls: "LineGeometry",
        name: lg.name,
        params: `nconds=${lg.nconds} nphases=${lg.nphases} spacing=${lg.spacing}`,
        line: lg.range.startLine,
      });
    }

    for (const ls of deck.lineSpacings.values()) {
      elements.push({
        cls: "LineSpacing",
        name: ls.name,
        params: `nconds=${ls.nconds} nphases=${ls.nphases}`,
        line: ls.range.startLine,
      });
    }

    for (const wd of deck.wireData.values()) {
      elements.push({
        cls: "WireData",
        name: wd.name,
        params: `diam=${wd.diam} rdac=${wd.rdac} gmrac=${wd.gmrac}`,
        line: wd.range.startLine,
      });
    }

    for (const cn of deck.cnData.values()) {
      elements.push({
        cls: "CNData",
        name: cn.name,
        params: `diam=${cn.diam} k=${cn.k}`,
        line: cn.range.startLine,
      });
    }

    for (const ts of deck.tsData.values()) {
      elements.push({
        cls: "TSData",
        name: ts.name,
        params: `diam=${ts.diam} diashield=${ts.diaShield}`,
        line: ts.range.startLine,
      });
    }

    for (const rc of deck.regControls.values()) {
      addBus(rc.bus);
      elements.push({
        cls: "RegControl",
        name: rc.name,
        params: `transformer=${rc.transformer} winding=${rc.winding} vreg=${rc.vreg} band=${rc.band}`,
        line: rc.range.startLine,
      });
    }

    for (const cc of deck.capControls.values()) {
      elements.push({
        cls: "CapControl",
        name: cc.name,
        params: `capacitor=${cc.capacitor} type=${cc.type} on=${cc.onSetting} off=${cc.offSetting}`,
        line: cc.range.startLine,
      });
    }

    for (const ic of deck.invControls.values()) {
      elements.push({
        cls: "InvControl",
        name: ic.name,
        params: `mode=${ic.mode} derlist=[${ic.derList.join(", ")}]`,
        line: ic.range.startLine,
      });
    }

    for (const tc of deck.tccCurves.values()) {
      elements.push({
        cls: "TCC_Curve",
        name: tc.name,
        params: `npts=${tc.npts}`,
        line: tc.range.startLine,
      });
    }

    for (const r of deck.relays.values()) {
      elements.push({
        cls: "Relay",
        name: r.name,
        params: `monitoredobj=${r.monitoredElement} type=${r.type}`,
        line: r.range.startLine,
      });
    }

    for (const r of deck.reclosers.values()) {
      elements.push({
        cls: "Recloser",
        name: r.name,
        params: `monitoredobj=${r.monitoredElement} shots=${r.numFastShots}`,
        line: r.range.startLine,
      });
    }

    for (const f of deck.fuses.values()) {
      elements.push({
        cls: "Fuse",
        name: f.name,
        params: `monitoredobj=${f.monitoredElement} ratedcurrent=${f.ratedCurrent}`,
        line: f.range.startLine,
      });
    }

    for (const s of deck.swtControls.values()) {
      elements.push({
        cls: "SwtControl",
        name: s.name,
        params: `switchedobj=${s.switchedObj} action=${s.action}`,
        line: s.range.startLine,
      });
    }

    if (deck.loadShapes) {
      for (const ls of deck.loadShapes.values()) {
        elements.push({
          cls: "LoadShape",
          name: ls.name,
          params: `npts=${ls.npts} interval=${ls.interval}`,
          line: ls.range.startLine,
        });
      }
    }

    elements.sort((a, b) => a.line - b.line);
    return { circuitName, elements, buses, deck };
  } catch (err) {
    return {
      circuitName: "OpenDSS Feeder",
      elements: [],
      buses: new Set<string>(),
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

type DssTab = "diagram" | "all" | "lines" | "loads";

export const OpenDssPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const isInspectorMode = mode === "inspector";
  const [tab, setTab] = useState<DssTab>(() => (isInspectorMode ? "all" : "diagram"));
  const effectiveTab: DssTab = isInspectorMode && tab === "diagram" ? "all" : tab;
  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"light" | "dark" | null>(null);
  const canvasTheme = canvasThemeOverride ?? colorMode;

  const parsed = useMemo(() => parseDssElements(code || ""), [code]);
  const lines = useMemo(() => parsed.elements.filter((e) => e.cls.toLowerCase() === "line"), [parsed]);
  const loads = useMemo(
    () => parsed.elements.filter((e) => ["load", "pvsystem", "generator", "storage"].includes(e.cls.toLowerCase())),
    [parsed],
  );

  const visible = effectiveTab === "lines" ? lines : effectiveTab === "loads" ? loads : parsed.elements;
  const title = (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) || `OpenDSS: ${parsed.circuitName}`;

  const svg = useMemo(() => {
    if (!parsed.deck) return "";
    return renderOpenDssFeederSvg(parsed.deck, canvasTheme);
  }, [parsed.deck, canvasTheme]);

  const columns = useMemo<PanelDataGridColumn<DssElementRow>[]>(
    () => [
      {
        key: "cls",
        label: "Class",
        sortValue: (el) => el.cls,
        render: (el) => <strong>{el.cls}</strong>,
      },
      {
        key: "name",
        label: "Name",
        mono: true,
        sortValue: (el) => el.name,
        render: (el) => el.name,
      },
      {
        key: "params",
        label: "Parameters",
        mono: true,
        sortValue: (el) => el.params,
        render: (el) => <span style={{ color: "var(--ms-text-2)" }}>{el.params || "—"}</span>,
      },
      {
        key: "line",
        label: "Line",
        align: "right",
        mono: true,
        sortValue: (el) => el.line,
        render: (el) => <span style={{ color: "var(--ms-text-3)" }}>L{el.line}</span>,
      },
    ],
    [],
  );

  const emptyMessage =
    parsed.error ??
    (effectiveTab === "lines"
      ? "No OpenDSS lines declared in this circuit."
      : effectiveTab === "loads"
        ? "No OpenDSS loads or DER elements declared in this circuit."
        : "No matching OpenDSS circuit elements parsed.");

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={`${parsed.buses.size} buses · ${lines.length} lines · ${loads.length} loads/DER`}
        badge={parsed.error ? { label: "Parse Error", tone: "danger" } : { label: "OpenDSS", tone: "info" }}
        actions={
          (effectiveTab === "diagram" && host?.exportFile) ||
          (mode === "artifact" && host?.openInModelScriptEditor && code) ? (
            <>
              {effectiveTab === "diagram" && host?.exportFile && (
                <PanelButton
                  onClick={() => host.exportFile?.("opendss-feeder-topology.svg", svg, "image/svg+xml")}
                  disabled={!svg}
                >
                  Export SVG
                </PanelButton>
              )}
              {mode === "artifact" && host?.openInModelScriptEditor && code && (
                <PanelButton
                  variant="primary"
                  onClick={() => host.openInModelScriptEditor?.(code, dialect || "opendss", title)}
                >
                  Open in ModelScript Editor
                </PanelButton>
              )}
            </>
          ) : undefined
        }
      />
      <PanelKpiStrip
        items={[
          { label: "Buses", value: parsed.buses.size },
          { label: "Lines", value: lines.length },
          { label: "Loads / DER", value: loads.length },
          { label: "Total Elements", value: parsed.elements.length },
        ]}
      />
      <PanelTabBar<DssTab>
        activeTab={effectiveTab}
        onSelect={setTab}
        tabs={
          isInspectorMode
            ? [
                { id: "all", label: "All", count: parsed.elements.length },
                { id: "lines", label: "Lines", count: lines.length },
                { id: "loads", label: "Loads & DER", count: loads.length },
              ]
            : [
                { id: "diagram", label: "Feeder Topology" },
                { id: "all", label: "All", count: parsed.elements.length },
                { id: "lines", label: "Lines", count: lines.length },
                { id: "loads", label: "Loads & DER", count: loads.length },
              ]
        }
      />
      {effectiveTab === "diagram" ? (
        <PanelSvgStage
          svg={svg}
          canvasTheme={canvasTheme}
          onToggleCanvasTheme={() =>
            setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
          }
          onRevealLine={host?.onRevealLine}
          emptyMessage={parsed.error ?? "Load an OpenDSS (.dss) distribution feeder script to view its topology."}
        />
      ) : (
        <PanelDataGrid
          rows={visible}
          columns={columns}
          rowKey={(el, idx) => `${el.cls}.${el.name}-${el.line}-${idx}`}
          searchPlaceholder="Filter OpenDSS elements by class, name, or parameters…"
          onRowClick={(el) => {
            if (el.line > 0) host?.onRevealLine?.(el.line, `${el.cls}.${el.name}`);
          }}
          emptyMessage={emptyMessage}
        />
      )}
    </PanelShell>
  );
};

export default OpenDssPanel;
