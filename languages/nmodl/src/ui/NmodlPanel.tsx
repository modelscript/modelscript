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
  type PanelKpiItem,
} from "@modelscript/design-tokens/panel";
import React, { useMemo, useState } from "react";
import { parseNmodl } from "../parser/nmodl-parser.js";
import type { NmodlModel, NmodlParameter, NmodlVariable } from "../types.js";

type NmodlTabId = "diagram" | "overview" | "parameters" | "states";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function getIonColor(ion: string, isDark: boolean): string {
  const lower = ion.toLowerCase();
  if (lower === "na") return isDark ? "#fb923c" : "#ea580c";
  if (lower === "k") return isDark ? "#38bdf8" : "#0284c7";
  if (lower === "ca") return isDark ? "#34d399" : "#059669";
  if (lower === "cl") return isDark ? "#c084fc" : "#9333ea";
  return isDark ? "#22d3ee" : "#0891b2";
}

function renderNmodlMechanismSvg(m: NmodlModel, theme: "dark" | "light"): string {
  const isDark = theme === "dark";
  const bg = isDark ? "#0b0f19" : "#f8fafc";
  const cardBg = isDark ? "#111827" : "#ffffff";
  const subCardBg = isDark ? "#1e293b" : "#f1f5f9";
  const membraneBg = isDark ? "rgba(56, 189, 248, 0.08)" : "rgba(2, 132, 199, 0.07)";
  const membraneBorder = isDark ? "#334155" : "#cbd5e1";
  const textPrimary = isDark ? "#f8fafc" : "#0f172a";
  const textMuted = isDark ? "#94a3b8" : "#64748b";
  const stateColor = isDark ? "#a78bfa" : "#7c3aed";
  const paramColor = isDark ? "#fbbf24" : "#d97706";
  const bpColor = isDark ? "#34d399" : "#059669";
  const edgeMuted = isDark ? "#64748b" : "#94a3b8";

  const ions = m.ions ?? [];
  const states = m.states ?? [];
  const params = m.parameters ?? [];
  const bpEqs = m.breakpointEquations ?? [];
  const derivEqs = m.derivativeEquations ?? [];

  const ionItems =
    ions.length > 0
      ? ions.map((ion) => ({
          ion: ion.ion,
          read: ion.read,
          write: ion.write,
          line: ion.range?.startLine,
        }))
      : [
          {
            ion: "membrane",
            read: m.assigned.filter((v) => v.name === "v").map((v) => v.name),
            write: m.assigned.filter((v) => v.name.startsWith("i")).map((v) => v.name),
            line: m.range?.startLine,
          },
        ];

  const ionBoxW = 190;
  const ionGap = 24;
  const minIonAreaW = ionItems.length * ionBoxW + Math.max(0, ionItems.length - 1) * ionGap + 80;

  const colW = 240;
  const colGap = 24;
  const padX = 28;
  const svgW = Math.max(820, padX * 2 + colW * 3 + colGap * 2, minIonAreaW);

  const visibleStates = states.slice(0, 10);
  const visibleParams = params.slice(0, 10);
  const visibleBp = bpEqs.slice(0, 8);

  const stateCardH = 44;
  const paramRowH = 26;
  const bpRowH = 34;

  const stateColH = Math.max(120, 44 + visibleStates.length * (stateCardH + 8) + 12);
  const bpColH = Math.max(120, 44 + visibleBp.length * (bpRowH + 8) + 32);
  const paramColH = Math.max(120, 44 + visibleParams.length * (paramRowH + 6) + 12);
  const lowerBlockH = Math.max(stateColH, bpColH, paramColH);

  const membraneY = 104;
  const membraneH = 96;
  const lowerY = membraneY + membraneH + 68;
  const svgH = lowerY + lowerBlockH + 46;

  // Ion blocks centered in membrane band
  const totalIonsW = ionItems.length * ionBoxW + Math.max(0, ionItems.length - 1) * ionGap;
  const ionStartX = (svgW - totalIonsW) / 2;

  const ionSvg = ionItems
    .map((item, idx) => {
      const ix = ionStartX + idx * (ionBoxW + ionGap);
      const iy = membraneY + 8;
      const color = getIonColor(item.ion, isDark);
      const lineAttr = item.line ? ` data-line="${item.line}"` : "";
      const readStr = item.read.length > 0 ? `READ: ${item.read.join(", ")}` : "READ: v";
      const writeStr = item.write.length > 0 ? `WRITE: ${item.write.join(", ")}` : "WRITE: —";
      const ionLabel = item.ion === "membrane" ? "Membrane Channel" : `USEION ${item.ion.toUpperCase()}`;
      return `<g data-entity-id="ion_${escapeXml(item.ion)}" data-entity-kind="ion"${lineAttr} transform="translate(${ix.toFixed(1)}, ${iy})" style="cursor:pointer;">
        <title>${escapeXml(ionLabel)} · ${escapeXml(readStr)} · ${escapeXml(writeStr)}</title>
        <rect width="${ionBoxW}" height="${membraneH - 16}" rx="10" fill="${cardBg}" stroke="${color}" stroke-width="2" />
        <text x="${ionBoxW / 2}" y="22" text-anchor="middle" font-family="Inter, system-ui, sans-serif" font-size="12" font-weight="700" fill="${color}">${escapeXml(ionLabel)}</text>
        <text x="${ionBoxW / 2}" y="42" text-anchor="middle" font-family="ui-monospace, monospace" font-size="10" fill="${textPrimary}">${escapeXml(readStr)}</text>
        <text x="${ionBoxW / 2}" y="58" text-anchor="middle" font-family="ui-monospace, monospace" font-size="10" font-weight="600" fill="${color}">${escapeXml(writeStr)}</text>
        <line x1="${ionBoxW / 2 - 30}" y1="-16" x2="${ionBoxW / 2 - 30}" y2="0" stroke="${color}" stroke-width="1.8" marker-end="url(#nm-arrow-muted)" />
        <line x1="${ionBoxW / 2 + 30}" y1="${membraneH - 16}" x2="${ionBoxW / 2 + 30}" y2="${membraneH + 2}" stroke="${color}" stroke-width="2" marker-end="url(#nm-arrow-muted)" />
      </g>`;
    })
    .join("\n");

  // Lower 3 columns: States, Breakpoint, Parameters
  const col1X = padX;
  const col2X = padX + colW + colGap;
  const col3X = padX + (colW + colGap) * 2;

  const statesCardsSvg =
    visibleStates.length === 0
      ? `<text x="14" y="64" font-family="Inter, system-ui, sans-serif" font-size="11" fill="${textMuted}">No STATE variables</text>`
      : visibleStates
          .map((st, idx) => {
            const cy = 42 + idx * (stateCardH + 8);
            const deriv = derivEqs.find((d) => d.stateName === st.name || d.lhs.replaceAll("'", "").trim() === st.name);
            const eqText = deriv ? `${deriv.lhs} = ${deriv.rhs}` : st.units ? `units: (${st.units})` : "ODE state";
            const eqShort = eqText.length > 28 ? `${eqText.slice(0, 26)}…` : eqText;
            const lineAttr = st.range?.startLine ? ` data-line="${st.range.startLine}"` : "";
            return `<g data-entity-id="state_${escapeXml(st.name)}" data-entity-kind="state"${lineAttr} transform="translate(12, ${cy})" style="cursor:pointer;">
              <title>STATE ${escapeXml(st.name)}${st.units ? ` (${escapeXml(st.units)})` : ""}${deriv ? ` · ${escapeXml(deriv.lhs)} = ${escapeXml(deriv.rhs)}` : ""}</title>
              <rect width="${colW - 24}" height="${stateCardH}" rx="6" fill="${subCardBg}" stroke="${stateColor}" stroke-opacity="0.55" stroke-width="1.2" />
              <text x="10" y="17" font-family="ui-monospace, monospace" font-size="11.5" font-weight="700" fill="${textPrimary}">${escapeXml(st.name)}${st.units ? ` (${escapeXml(st.units)})` : ""}</text>
              <text x="10" y="34" font-family="ui-monospace, monospace" font-size="9.5" fill="${textMuted}">${escapeXml(eqShort)}</text>
            </g>`;
          })
          .join("\n");

  const bpCardsSvg =
    visibleBp.length === 0
      ? `<text x="14" y="64" font-family="Inter, system-ui, sans-serif" font-size="11" fill="${textMuted}">No BREAKPOINT equations</text>`
      : visibleBp
          .map((eq, idx) => {
            const cy = 42 + idx * (bpRowH + 8);
            const fullEq = `${eq.lhs} = ${eq.rhs}`;
            const eqShort = fullEq.length > 29 ? `${fullEq.slice(0, 27)}…` : fullEq;
            const lineAttr = eq.range?.startLine ? ` data-line="${eq.range.startLine}"` : "";
            return `<g data-entity-id="bp_${idx + 1}" data-entity-kind="equation"${lineAttr} transform="translate(12, ${cy})" style="cursor:pointer;">
              <title>${escapeXml(fullEq)}</title>
              <rect width="${colW - 24}" height="${bpRowH}" rx="6" fill="${subCardBg}" stroke="${bpColor}" stroke-opacity="0.5" stroke-width="1.2" />
              <text x="10" y="21" font-family="ui-monospace, monospace" font-size="10.5" fill="${textPrimary}">${escapeXml(eqShort)}</text>
            </g>`;
          })
          .join("\n");

  const paramCardsSvg =
    visibleParams.length === 0
      ? `<text x="14" y="64" font-family="Inter, system-ui, sans-serif" font-size="11" fill="${textMuted}">No PARAMETER entries</text>`
      : visibleParams
          .map((p, idx) => {
            const cy = 42 + idx * (paramRowH + 6);
            const valStr = p.units ? `${p.val} (${p.units})` : `${p.val}`;
            const lineAttr = p.range?.startLine ? ` data-line="${p.range.startLine}"` : "";
            return `<g data-entity-id="param_${escapeXml(p.name)}" data-entity-kind="parameter"${lineAttr} transform="translate(12, ${cy})" style="cursor:pointer;">
              <title>${escapeXml(p.name)} = ${escapeXml(valStr)}</title>
              <rect width="${colW - 24}" height="${paramRowH}" rx="5" fill="${subCardBg}" stroke="${paramColor}" stroke-opacity="0.45" stroke-width="1" />
              <text x="9" y="17" font-family="ui-monospace, monospace" font-size="10.5" font-weight="700" fill="${textPrimary}">${escapeXml(p.name)}</text>
              <text x="${colW - 33}" y="17" text-anchor="end" font-family="ui-monospace, monospace" font-size="10" fill="${paramColor}">${escapeXml(valStr.length > 16 ? `${valStr.slice(0, 14)}…` : valStr)}</text>
            </g>`;
          })
          .join("\n");

  const assignedNames = m.assigned
    .map((a) => a.name)
    .slice(0, 6)
    .join(", ");
  const assignedSummary = assignedNames ? `ASSIGNED: ${assignedNames}${m.assigned.length > 6 ? "…" : ""}` : "";

  const headerTitle = `Mechanism Diagram · ${m.suffix || "NMODL"}`;
  const headerSub = `${m.title ? `${m.title} · ` : ""}${ions.length} ions · ${states.length} states · ${params.length} parameters`;

  // Connectors between State -> Breakpoint -> Membrane Ion Flows <- Parameters
  const flowLinesSvg = `
    <path d="M ${col1X + colW} ${lowerY + 60} L ${col2X} ${lowerY + 60}" fill="none" stroke="${stateColor}" stroke-width="1.8" stroke-dasharray="4 3" marker-end="url(#nm-arrow-state)" />
    <path d="M ${col3X} ${lowerY + 60} L ${col2X + colW} ${lowerY + 60}" fill="none" stroke="${paramColor}" stroke-width="1.8" stroke-dasharray="4 3" marker-end="url(#nm-arrow-param)" />
    <path d="M ${col2X + colW / 2} ${lowerY} L ${svgW / 2} ${membraneY + membraneH + 6}" fill="none" stroke="${bpColor}" stroke-width="2" marker-end="url(#nm-arrow-bp)" />
    <path d="M ${col1X + colW / 2} ${lowerY} C ${col1X + colW / 2} ${lowerY - 32}, ${svgW / 2 - 80} ${membraneY + membraneH + 34}, ${svgW / 2 - 40} ${membraneY + membraneH + 6}" fill="none" stroke="${stateColor}" stroke-width="1.5" stroke-dasharray="4 3" marker-end="url(#nm-arrow-state)" />
  `;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" style="background:${bg};">
  <defs>
    <marker id="nm-arrow-muted" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${edgeMuted}" />
    </marker>
    <marker id="nm-arrow-state" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${stateColor}" />
    </marker>
    <marker id="nm-arrow-param" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${paramColor}" />
    </marker>
    <marker id="nm-arrow-bp" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${bpColor}" />
    </marker>
  </defs>
  <rect width="100%" height="100%" fill="${bg}" />
  <text x="28" y="28" font-family="Inter, system-ui, sans-serif" font-size="14" font-weight="700" fill="${textPrimary}">${escapeXml(headerTitle)}</text>
  <text x="28" y="45" font-family="Inter, system-ui, sans-serif" font-size="10.5" fill="${textMuted}">${escapeXml(headerSub)}</text>

  <text x="28" y="${membraneY - 10}" font-family="Inter, system-ui, sans-serif" font-size="10" font-weight="700" fill="${textMuted}">EXTRACELLULAR / MEMBRANE BILAYER ION FLUX</text>
  <rect x="28" y="${membraneY}" width="${svgW - 56}" height="${membraneH}" rx="12" fill="${membraneBg}" stroke="${membraneBorder}" stroke-width="1.5" stroke-dasharray="6 4" />
  <text x="40" y="${membraneY + membraneH + 14}" font-family="Inter, system-ui, sans-serif" font-size="9.5" fill="${textMuted}">INTRACELLULAR COMPARTMENT</text>

  <g>${flowLinesSvg}</g>
  <g>${ionSvg}</g>

  <g transform="translate(${col1X}, ${lowerY})">
    <rect width="${colW}" height="${lowerBlockH}" rx="8" fill="${cardBg}" stroke="${stateColor}" stroke-width="1.6" />
    <text x="12" y="24" font-family="Inter, system-ui, sans-serif" font-size="11.5" font-weight="700" fill="${stateColor}">STATE &amp; DERIVATIVE (${states.length})</text>
    ${statesCardsSvg}
    ${states.length > visibleStates.length ? `<text x="12" y="${lowerBlockH - 10}" font-family="Inter, system-ui, sans-serif" font-size="9.5" fill="${textMuted}">+${states.length - visibleStates.length} more states</text>` : ""}
  </g>

  <g transform="translate(${col2X}, ${lowerY})">
    <rect width="${colW}" height="${lowerBlockH}" rx="8" fill="${cardBg}" stroke="${bpColor}" stroke-width="1.6" />
    <text x="12" y="24" font-family="Inter, system-ui, sans-serif" font-size="11.5" font-weight="700" fill="${bpColor}">BREAKPOINT EQUATIONS (${bpEqs.length})</text>
    ${bpCardsSvg}
    ${assignedSummary ? `<text x="12" y="${lowerBlockH - 12}" font-family="ui-monospace, monospace" font-size="9.5" fill="${textMuted}">${escapeXml(assignedSummary)}</text>` : ""}
  </g>

  <g transform="translate(${col3X}, ${lowerY})">
    <rect width="${colW}" height="${lowerBlockH}" rx="8" fill="${cardBg}" stroke="${paramColor}" stroke-width="1.6" />
    <text x="12" y="24" font-family="Inter, system-ui, sans-serif" font-size="11.5" font-weight="700" fill="${paramColor}">KEY PARAMETERS (${params.length})</text>
    ${paramCardsSvg}
    ${params.length > visibleParams.length ? `<text x="12" y="${lowerBlockH - 10}" font-family="Inter, system-ui, sans-serif" font-size="9.5" fill="${textMuted}">+${params.length - visibleParams.length} more parameters</text>` : ""}
  </g>
</svg>`;
}

export const NmodlPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const isInspectorMode = mode === "inspector";
  const [activeTab, setActiveTab] = useState<NmodlTabId>(() => (isInspectorMode ? "overview" : "diagram"));
  const effectiveTab: NmodlTabId = isInspectorMode && activeTab === "diagram" ? "overview" : activeTab;
  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"light" | "dark" | null>(null);
  const canvasTheme = canvasThemeOverride ?? colorMode;

  const computed = useMemo(() => {
    if (!code.trim()) return { doc: null, error: undefined as string | undefined };
    try {
      return { doc: parseNmodl(code), error: undefined };
    } catch (err) {
      return { doc: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const m = computed.doc?.model;
  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    m?.title ||
    m?.suffix ||
    "NMODL Ion Channel Mechanism";

  const svg = useMemo(() => {
    if (!m) return "";
    return renderNmodlMechanismSvg(m, canvasTheme);
  }, [m, canvasTheme]);

  const params = m?.parameters ?? [];
  const states = m?.states ?? [];

  const paramColumns = useMemo<PanelDataGridColumn<NmodlParameter>[]>(
    () => [
      {
        key: "name",
        label: "Parameter",
        mono: true,
        sortable: true,
        sortValue: (p) => p.name,
        render: (p) => <strong>{p.name}</strong>,
      },
      {
        key: "val",
        label: "Default",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (p) => p.val,
        render: (p) => p.val ?? "—",
      },
      {
        key: "units",
        label: "Units",
        mono: true,
        sortable: true,
        sortValue: (p) => p.units ?? "",
        render: (p) => <span style={{ color: "var(--ms-text-2)" }}>{p.units ?? "—"}</span>,
      },
    ],
    [],
  );

  const stateColumns = useMemo<PanelDataGridColumn<NmodlVariable>[]>(
    () => [
      {
        key: "name",
        label: "State",
        mono: true,
        sortable: true,
        sortValue: (st) => st.name,
        render: (st) => <strong>{st.name}</strong>,
      },
      {
        key: "units",
        label: "Units",
        mono: true,
        sortable: true,
        sortValue: (st) => st.units ?? "",
        render: (st) => <span style={{ color: "var(--ms-text-2)" }}>{st.units ?? "—"}</span>,
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(
    () => [
      { label: "Mechanism", value: m?.suffix ?? "—", tone: "info" },
      { label: "States", value: states.length },
      { label: "Parameters", value: params.length },
      { label: "Ions", value: m?.ions?.length ?? 0 },
    ],
    [m, states.length, params.length],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="NEURON NMODL Electrophysiology"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "NMODL", tone: "info" }}
        actions={
          (effectiveTab === "diagram" && host.exportFile) ||
          (mode === "artifact" && host.openInModelScriptEditor && code) ? (
            <>
              {effectiveTab === "diagram" && host.exportFile && (
                <PanelButton
                  onClick={() => host.exportFile?.("nmodl-mechanism.svg", svg, "image/svg+xml")}
                  disabled={!svg}
                >
                  Export SVG
                </PanelButton>
              )}
              {mode === "artifact" && host.openInModelScriptEditor && code && (
                <PanelButton
                  variant="primary"
                  onClick={() => host.openInModelScriptEditor?.(code, dialect || "nmodl", title)}
                >
                  Open in ModelScript Editor
                </PanelButton>
              )}
            </>
          ) : undefined
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<NmodlTabId>
        activeTab={effectiveTab}
        onSelect={setActiveTab}
        tabs={
          isInspectorMode
            ? [
                { id: "overview", label: "Neuron Block" },
                { id: "parameters", label: "Parameters", count: params.length },
                { id: "states", label: "States", count: states.length },
              ]
            : [
                { id: "diagram", label: "Mechanism Diagram" },
                { id: "overview", label: "Neuron Block" },
                { id: "parameters", label: "Parameters", count: params.length },
                { id: "states", label: "States", count: states.length },
              ]
        }
      />

      {effectiveTab === "diagram" && (
        <PanelSvgStage
          svg={svg}
          canvasTheme={canvasTheme}
          onToggleCanvasTheme={() =>
            setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
          }
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load an NMODL (.mod) ion channel mechanism to view its block diagram."}
        />
      )}

      {effectiveTab === "overview" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "8px",
          }}
        >
          <div
            style={{
              padding: "8px 10px",
              borderRadius: "6px",
              background: "var(--ms-bg-alt)",
              border: "1px solid var(--ms-border)",
              fontFamily: "var(--ms-font-mono)",
            }}
          >
            SUFFIX: <strong>{m?.suffix ?? "—"}</strong>
          </div>
          <div
            style={{
              padding: "8px 10px",
              borderRadius: "6px",
              background: "var(--ms-bg-alt)",
              border: "1px solid var(--ms-border)",
              fontFamily: "var(--ms-font-mono)",
            }}
          >
            RANGE: {(m?.ranges ?? []).join(", ") || "—"}
          </div>
          <div
            style={{
              padding: "8px 10px",
              borderRadius: "6px",
              background: "var(--ms-bg-alt)",
              border: "1px solid var(--ms-border)",
              fontFamily: "var(--ms-font-mono)",
            }}
          >
            USEION: {(m?.ions ?? []).map((ion) => ion.ion).join(", ") || "—"}
          </div>
        </div>
      )}

      {effectiveTab === "parameters" && (
        <PanelDataGrid
          rows={params}
          columns={paramColumns}
          rowKey={(p, idx) => `${p.name}-${idx}`}
          searchPlaceholder="Filter NMODL parameters by name or units…"
          onRowClick={(p) => p.range?.startLine && host.onRevealLine?.(p.range.startLine, p.name)}
          emptyMessage="No NMODL parameters declared."
        />
      )}

      {effectiveTab === "states" && (
        <PanelDataGrid
          rows={states}
          columns={stateColumns}
          rowKey={(st, idx) => `${st.name}-${idx}`}
          searchPlaceholder="Filter NMODL state variables…"
          onRowClick={(st) => st.range?.startLine && host.onRevealLine?.(st.range.startLine, st.name)}
          emptyMessage="No NMODL state variables declared."
        />
      )}
    </PanelShell>
  );
};

export default NmodlPanel;
