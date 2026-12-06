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
import { scanScadDeclarations } from "../lsp-providers.js";

interface ScadSymbol {
  kind: "module" | "function" | "param";
  name: string;
  detail: string;
  line: number;
}

interface ScadCallSite {
  name: string;
  line: number;
  category: "primitive" | "boolean";
}

function offsetToLine(source: string, offset: number): number {
  let line = 1;
  const limit = Math.min(offset, source.length);
  for (let i = 0; i < limit; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

const SCAD_PRIMITIVE_NAMES = new Set([
  "cube",
  "sphere",
  "cylinder",
  "polyhedron",
  "circle",
  "square",
  "polygon",
  "text",
  "torus",
  "linear_extrude",
  "rotate_extrude",
  "projection",
  "offset",
]);

const SCAD_BOOLEAN_NAMES = new Set(["union", "difference", "intersection", "hull", "minkowski"]);

function scanScadCalls(source: string): ScadCallSite[] {
  const calls: ScadCallSite[] = [];
  let i = 0;
  let line = 1;
  const len = source.length;
  while (i < len) {
    const ch = source[i]!;
    if (ch === "\n") {
      line++;
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      while (i < len && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      const close = source.indexOf("*/", i + 2);
      const end = close !== -1 ? close + 2 : len;
      for (let k = i; k < end; k++) {
        if (source[k] === "\n") line++;
      }
      i = end;
      continue;
    }
    if (ch === '"') {
      i++;
      while (i < len && source[i] !== '"') {
        if (source[i] === "\n") line++;
        if (source[i] === "\\" && i + 1 < len) {
          if (source[i + 1] === "\n") line++;
          i += 2;
        } else {
          i++;
        }
      }
      i++;
      continue;
    }
    const c = source.charCodeAt(i);
    if ((c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95) {
      const start = i;
      const startLine = line;
      i++;
      while (i < len) {
        const cc = source.charCodeAt(i);
        if ((cc >= 65 && cc <= 90) || (cc >= 97 && cc <= 122) || (cc >= 48 && cc <= 57) || cc === 95) i++;
        else break;
      }
      const word = source.slice(start, i);
      const isPrim = SCAD_PRIMITIVE_NAMES.has(word);
      const isBool = SCAD_BOOLEAN_NAMES.has(word);
      if (isPrim || isBool) {
        let j = i;
        while (j < len && (source[j] === " " || source[j] === "\t" || source[j] === "\r" || source[j] === "\n")) j++;
        if (source[j] === "(") {
          calls.push({ name: word, line: startLine, category: isPrim ? "primitive" : "boolean" });
        }
      }
      continue;
    }
    i++;
  }
  return calls;
}

function inspectScadSource(source: string): {
  symbols: ScadSymbol[];
  primitives: string[];
  primitiveCalls: ScadCallSite[];
  booleanCalls: ScadCallSite[];
} {
  const declarations = scanScadDeclarations(source);
  const symbols: ScadSymbol[] = declarations.map((decl) => ({
    kind: decl.kind === "variable" ? "param" : decl.kind,
    name: decl.name,
    detail: decl.detail,
    line: offsetToLine(source, decl.startOffset),
  }));
  const allCalls = scanScadCalls(source);
  const primitiveCalls = allCalls.filter((c) => c.category === "primitive");
  const booleanCalls = allCalls.filter((c) => c.category === "boolean");
  const primitives = primitiveCalls.map((c) => c.name);
  return { symbols, primitives, primitiveCalls, booleanCalls };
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

interface BreakdownEntry {
  name: string;
  count: number;
  firstLine: number;
  category: "primitive" | "boolean";
}

function aggregateCalls(calls: ScadCallSite[]): BreakdownEntry[] {
  const map = new Map<string, BreakdownEntry>();
  for (const c of calls) {
    const existing = map.get(c.name);
    if (existing) {
      existing.count++;
    } else {
      map.set(c.name, { name: c.name, count: 1, firstLine: c.line, category: c.category });
    }
  }
  return Array.from(map.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

function renderScadCsgSvg(opts: {
  params: ScadSymbol[];
  modules: ScadSymbol[];
  primitiveCalls: ScadCallSite[];
  booleanCalls: ScadCallSite[];
  theme: "dark" | "light";
}): string {
  const { params, modules, primitiveCalls, booleanCalls, theme } = opts;
  if (params.length === 0 && modules.length === 0 && primitiveCalls.length === 0 && booleanCalls.length === 0) {
    return "";
  }

  const isDark = theme === "dark";
  const pal = {
    bg: isDark ? "#0b0f19" : "#f8fafc",
    grid: isDark ? "rgba(148,163,184,0.08)" : "rgba(15,23,42,0.06)",
    cardBg: isDark ? "#131b2e" : "#ffffff",
    cardBorder: isDark ? "#2a3958" : "#cbd5e1",
    headerText: isDark ? "#f1f5f9" : "#0f172a",
    text: isDark ? "#e2e8f0" : "#1e293b",
    muted: isDark ? "#94a3b8" : "#64748b",
    paramAccent: isDark ? "#f59e0b" : "#d97706",
    paramBg: isDark ? "rgba(245,158,11,0.16)" : "rgba(217,119,6,0.12)",
    modAccent: isDark ? "#38bdf8" : "#0284c7",
    modBg: isDark ? "rgba(56,189,248,0.16)" : "rgba(2,132,199,0.12)",
    fnAccent: isDark ? "#a78bfa" : "#7c3aed",
    fnBg: isDark ? "rgba(167,139,250,0.16)" : "rgba(124,58,237,0.12)",
    primAccent: isDark ? "#34d399" : "#059669",
    primBg: isDark ? "rgba(52,211,153,0.16)" : "rgba(5,150,105,0.12)",
    boolAccent: isDark ? "#fb7185" : "#e11d48",
    boolBg: isDark ? "rgba(251,113,133,0.16)" : "rgba(225,29,72,0.12)",
    barTrack: isDark ? "#1e293b" : "#e2e8f0",
    edgeStroke: isDark ? "#475569" : "#94a3b8",
  };

  const primBreakdown = aggregateCalls(primitiveCalls);
  const boolBreakdown = aggregateCalls(booleanCalls);
  const maxPrimCount = Math.max(1, ...primBreakdown.map((p) => p.count), ...boolBreakdown.map((b) => b.count));

  const colW = 240;
  const colGap = 64;
  const topY = 86;

  // Determine active columns
  const cols: Array<{ key: "params" | "modules" | "csg"; title: string; x: number }> = [];
  let nextX = 36;
  if (params.length > 0) {
    cols.push({ key: "params", title: `PARAMETERS (${params.length})`, x: nextX });
    nextX += colW + colGap;
  }
  if (modules.length > 0) {
    cols.push({ key: "modules", title: `MODULES & FUNCTIONS (${modules.length})`, x: nextX });
    nextX += colW + colGap;
  }
  if (primBreakdown.length > 0 || boolBreakdown.length > 0) {
    cols.push({
      key: "csg",
      title: `CSG PRIMITIVES (${primitiveCalls.length})`,
      x: nextX,
    });
    nextX += colW + 30 + colGap;
  }

  const paramCardH = 54;
  const modCardH = 62;
  const csgRowH = 44;
  const rowGap = 14;

  const paramsH = params.length * (paramCardH + rowGap);
  const modsH = modules.length * (modCardH + rowGap);
  const csgRowsTotal = primBreakdown.length + (boolBreakdown.length > 0 ? boolBreakdown.length + 1 : 0);
  const csgH = csgRowsTotal * (csgRowH + 10);

  const width = Math.max(720, nextX - colGap + 36);
  const height = Math.max(340, topY + Math.max(paramsH, modsH, csgH) + 36);

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;">`,
  );
  parts.push(`<defs>`);
  parts.push(
    `  <pattern id="scad-grid" width="24" height="24" patternUnits="userSpaceOnUse"><path d="M 24 0 L 0 0 0 24" fill="none" stroke="${pal.grid}" stroke-width="1"/></pattern>`,
  );
  parts.push(
    `  <marker id="scad-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${pal.edgeStroke}"/></marker>`,
  );
  parts.push(`</defs>`);
  parts.push(`<rect width="${width}" height="${height}" fill="${pal.bg}" />`);
  parts.push(`<rect width="${width}" height="${height}" fill="url(#scad-grid)" />`);

  // Header & Legend
  parts.push(
    `<text x="36" y="34" fill="${pal.headerText}" font-size="15" font-weight="700">OpenSCAD CSG Structure</text>`,
  );
  parts.push(
    `<text x="36" y="52" fill="${pal.muted}" font-size="11.5">${params.length} parameters · ${modules.length} modules/functions · ${primitiveCalls.length} CSG primitives · ${booleanCalls.length} boolean ops</text>`,
  );

  const legend = [
    { label: "Parameter", color: pal.paramAccent },
    { label: "Module", color: pal.modAccent },
    { label: "Function", color: pal.fnAccent },
    { label: "CSG Primitive", color: pal.primAccent },
  ];
  let lx = width - 36;
  for (let i = legend.length - 1; i >= 0; i--) {
    const item = legend[i]!;
    const itemW = item.label.length * 6.5 + 20;
    lx -= itemW;
    parts.push(`<rect x="${lx}" y="22" width="10" height="10" rx="2" fill="${item.color}" />`);
    parts.push(`<text x="${lx + 14}" y="31" fill="${pal.muted}" font-size="11">${escXml(item.label)}</text>`);
    lx -= 10;
  }

  // Record column anchors for subtle structural connectors
  const colAnchors = new Map<string, { leftX: number; rightX: number; midY: number }>();
  for (const col of cols) {
    parts.push(
      `<text x="${col.x}" y="${topY - 12}" fill="${pal.muted}" font-size="10.5" font-weight="700" letter-spacing="0.06em">${escXml(col.title)}</text>`,
    );
    const w = col.key === "csg" ? colW + 30 : colW;
    const h = col.key === "params" ? paramsH : col.key === "modules" ? modsH : csgH;
    colAnchors.set(col.key, { leftX: col.x, rightX: col.x + w, midY: topY + Math.max(40, h / 2) });
  }

  // Draw flow connectors between adjacent columns
  for (let i = 0; i < cols.length - 1; i++) {
    const a = colAnchors.get(cols[i]!.key);
    const b = colAnchors.get(cols[i + 1]!.key);
    if (!a || !b) continue;
    const dx = (b.leftX - a.rightX) * 0.5;
    parts.push(
      `<path d="M ${a.rightX + 4} ${a.midY} C ${a.rightX + dx} ${a.midY}, ${b.leftX - dx} ${b.midY}, ${b.leftX - 8} ${b.midY}" fill="none" stroke="${pal.edgeStroke}" stroke-width="1.6" stroke-dasharray="4 3" marker-end="url(#scad-arrow)" />`,
    );
  }

  // Column: Parameters
  const paramCol = cols.find((c) => c.key === "params");
  if (paramCol) {
    params.forEach((p, idx) => {
      const y = topY + idx * (paramCardH + rowGap);
      parts.push(
        `<g data-entity-id="${escXml(p.name)}" data-entity-kind="param" data-line="${p.line}" style="cursor:pointer;">`,
      );
      parts.push(
        `  <rect x="${paramCol.x}" y="${y}" width="${colW}" height="${paramCardH}" rx="8" fill="${pal.cardBg}" stroke="${pal.cardBorder}" stroke-width="1.2" />`,
      );
      parts.push(
        `  <rect x="${paramCol.x}" y="${y}" width="4" height="${paramCardH}" rx="2" fill="${pal.paramAccent}" />`,
      );
      parts.push(`  <rect x="${paramCol.x + 12}" y="${y + 8}" width="48" height="15" rx="4" fill="${pal.paramBg}" />`);
      parts.push(
        `  <text x="${paramCol.x + 36}" y="${y + 18.5}" text-anchor="middle" fill="${pal.paramAccent}" font-size="9" font-weight="700">PARAM</text>`,
      );
      parts.push(
        `  <text x="${paramCol.x + colW - 10}" y="${y + 18.5}" text-anchor="end" fill="${pal.muted}" font-size="10" font-family="ui-monospace, monospace">L${p.line}</text>`,
      );
      parts.push(
        `  <text x="${paramCol.x + 12}" y="${y + 39}" fill="${pal.text}" font-size="12" font-weight="600" font-family="ui-monospace, monospace">${escXml(trunc(`${p.name} = ${p.detail}`, 28))}</text>`,
      );
      parts.push(`</g>`);
    });
  }

  // Column: Modules & Functions
  const modCol = cols.find((c) => c.key === "modules");
  if (modCol) {
    modules.forEach((m, idx) => {
      const y = topY + idx * (modCardH + rowGap);
      const isMod = m.kind === "module";
      const accent = isMod ? pal.modAccent : pal.fnAccent;
      const badgeBg = isMod ? pal.modBg : pal.fnBg;
      const badgeText = isMod ? "MODULE" : "FUNCTION";
      parts.push(
        `<g data-entity-id="${escXml(m.name)}" data-entity-kind="${m.kind}" data-line="${m.line}" style="cursor:pointer;">`,
      );
      parts.push(
        `  <rect x="${modCol.x}" y="${y}" width="${colW}" height="${modCardH}" rx="8" fill="${pal.cardBg}" stroke="${pal.cardBorder}" stroke-width="1.2" />`,
      );
      parts.push(`  <rect x="${modCol.x}" y="${y}" width="4" height="${modCardH}" rx="2" fill="${accent}" />`);
      parts.push(`  <rect x="${modCol.x + 12}" y="${y + 8}" width="58" height="15" rx="4" fill="${badgeBg}" />`);
      parts.push(
        `  <text x="${modCol.x + 41}" y="${y + 18.5}" text-anchor="middle" fill="${accent}" font-size="9" font-weight="700">${badgeText}</text>`,
      );
      parts.push(
        `  <text x="${modCol.x + colW - 10}" y="${y + 18.5}" text-anchor="end" fill="${pal.muted}" font-size="10" font-family="ui-monospace, monospace">L${m.line}</text>`,
      );
      parts.push(
        `  <text x="${modCol.x + 12}" y="${y + 37}" fill="${pal.text}" font-size="12.5" font-weight="700">${escXml(trunc(m.name, 26))}</text>`,
      );
      parts.push(
        `  <text x="${modCol.x + 12}" y="${y + 52}" fill="${pal.muted}" font-size="10.5" font-family="ui-monospace, monospace">${escXml(trunc(m.detail || "()", 30))}</text>`,
      );
      parts.push(`</g>`);
    });
  }

  // Column: CSG Primitives & Boolean Ops Breakdown
  const csgCol = cols.find((c) => c.key === "csg");
  if (csgCol) {
    const csgW = colW + 30;
    let curY = topY;

    const renderBreakdownRow = (entry: BreakdownEntry) => {
      const accent = entry.category === "primitive" ? pal.primAccent : pal.boolAccent;
      const badgeBg = entry.category === "primitive" ? pal.primBg : pal.boolBg;
      const barMaxW = csgW - 24;
      const barFillW = Math.max(10, Math.round((entry.count / maxPrimCount) * barMaxW));
      parts.push(
        `<g data-entity-id="${escXml(entry.name)}" data-entity-kind="${entry.category}" data-line="${entry.firstLine}" style="cursor:pointer;">`,
      );
      parts.push(
        `  <rect x="${csgCol.x}" y="${curY}" width="${csgW}" height="${csgRowH}" rx="8" fill="${pal.cardBg}" stroke="${pal.cardBorder}" stroke-width="1.2" />`,
      );
      parts.push(
        `  <text x="${csgCol.x + 12}" y="${curY + 18}" fill="${pal.text}" font-size="12" font-weight="700" font-family="ui-monospace, monospace">${escXml(entry.name)}</text>`,
      );
      parts.push(
        `  <rect x="${csgCol.x + csgW - 76}" y="${curY + 6}" width="32" height="16" rx="4" fill="${badgeBg}" />`,
      );
      parts.push(
        `  <text x="${csgCol.x + csgW - 60}" y="${curY + 17.5}" text-anchor="middle" fill="${accent}" font-size="10" font-weight="700" font-family="ui-monospace, monospace">×${entry.count}</text>`,
      );
      parts.push(
        `  <text x="${csgCol.x + csgW - 12}" y="${curY + 17.5}" text-anchor="end" fill="${pal.muted}" font-size="10" font-family="ui-monospace, monospace">L${entry.firstLine}</text>`,
      );
      parts.push(
        `  <rect x="${csgCol.x + 12}" y="${curY + 29}" width="${barMaxW}" height="6" rx="3" fill="${pal.barTrack}" />`,
      );
      parts.push(
        `  <rect x="${csgCol.x + 12}" y="${curY + 29}" width="${barFillW}" height="6" rx="3" fill="${accent}" />`,
      );
      parts.push(`</g>`);
      curY += csgRowH + 10;
    };

    for (const p of primBreakdown) {
      renderBreakdownRow(p);
    }

    if (boolBreakdown.length > 0) {
      curY += 8;
      parts.push(
        `<text x="${csgCol.x}" y="${curY + 12}" fill="${pal.muted}" font-size="10.5" font-weight="700" letter-spacing="0.06em">CSG BOOLEAN OPS (${booleanCalls.length})</text>`,
      );
      curY += 22;
      for (const b of boolBreakdown) {
        renderBreakdownRow(b);
      }
    }
  }

  parts.push(`</svg>`);
  return parts.join("\n");
}

type ScadTab = "diagram" | "params" | "modules";

export const ScadPanel: React.FC<LanguagePanelProps> = ({ code, dialect, colorMode, mode, isFullScreen, host }) => {
  const isInspectorMode = mode === "inspector";
  const [tab, setTab] = useState<ScadTab>(() => (isInspectorMode ? "params" : "diagram"));
  const effectiveTab: ScadTab = isInspectorMode && tab === "diagram" ? "params" : tab;
  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"dark" | "light" | null>(null);
  const canvasTheme = canvasThemeOverride ?? colorMode;

  const { symbols, primitives, primitiveCalls, booleanCalls } = useMemo(() => inspectScadSource(code || ""), [code]);
  const params = useMemo(() => symbols.filter((s) => s.kind === "param"), [symbols]);
  const modules = useMemo(() => symbols.filter((s) => s.kind !== "param"), [symbols]);

  const diagramSvg = useMemo(
    () =>
      renderScadCsgSvg({
        params,
        modules,
        primitiveCalls,
        booleanCalls,
        theme: canvasTheme,
      }),
    [params, modules, primitiveCalls, booleanCalls, canvasTheme],
  );

  const title = "OpenSCAD Parametric CSG Inspector";

  const paramColumns = useMemo<PanelDataGridColumn<ScadSymbol>[]>(
    () => [
      { key: "name", label: "Name", mono: true, sortable: true, sortValue: (s) => s.name, render: (s) => s.name },
      {
        key: "detail",
        label: "Value",
        mono: true,
        sortable: true,
        sortValue: (s) => s.detail,
        render: (s) => <span style={{ opacity: 0.85 }}>{s.detail}</span>,
      },
      {
        key: "line",
        label: "Line",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (s) => s.line,
        render: (s) => `L${s.line}`,
      },
    ],
    [],
  );

  const moduleColumns = useMemo<PanelDataGridColumn<ScadSymbol>[]>(
    () => [
      { key: "name", label: "Name", mono: true, sortable: true, sortValue: (s) => s.name, render: (s) => s.name },
      {
        key: "detail",
        label: "Signature",
        mono: true,
        sortable: true,
        sortValue: (s) => s.detail,
        render: (s) => <span style={{ opacity: 0.85 }}>{s.detail}</span>,
      },
      {
        key: "line",
        label: "Line",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (s) => s.line,
        render: (s) => `L${s.line}`,
      },
    ],
    [],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={`${modules.length} modules/functions · ${params.length} parameters · ${primitives.length} CSG primitives`}
        actions={
          <>
            {effectiveTab === "diagram" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("scad-csg-structure.svg", diagramSvg, "image/svg+xml")}
                disabled={!diagramSvg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "scad", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />
      <PanelKpiStrip
        items={[
          { label: "Parameters", value: params.length },
          { label: "Modules / Fns", value: modules.length },
          { label: "CSG Primitives", value: primitives.length },
        ]}
      />
      <PanelTabBar
        activeTab={effectiveTab}
        onSelect={(id) => setTab(id as ScadTab)}
        tabs={
          isInspectorMode
            ? [
                { id: "params", label: `Parameters (${params.length})` },
                { id: "modules", label: `Modules & Functions (${modules.length})` },
              ]
            : [
                { id: "diagram", label: "CSG Structure" },
                { id: "params", label: `Parameters (${params.length})` },
                { id: "modules", label: `Modules & Functions (${modules.length})` },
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
          emptyMessage="No OpenSCAD modules, parameters, or CSG primitives detected."
        />
      )}
      {effectiveTab === "params" && (
        <PanelDataGrid
          rows={params}
          columns={paramColumns}
          rowKey={(s, idx) => `${s.name}-${idx}`}
          searchPlaceholder="Filter OpenSCAD parameters by name or value…"
          onRowClick={(s) => host.onRevealLine?.(s.line, s.name)}
          emptyMessage="No top-level OpenSCAD parameters declared."
        />
      )}
      {effectiveTab === "modules" && (
        <PanelDataGrid
          rows={modules}
          columns={moduleColumns}
          rowKey={(s, idx) => `${s.name}-${idx}`}
          searchPlaceholder="Filter OpenSCAD modules and functions…"
          onRowClick={(s) => host.onRevealLine?.(s.line, s.name)}
          emptyMessage="No OpenSCAD modules or functions declared."
        />
      )}
    </PanelShell>
  );
};

export default ScadPanel;
