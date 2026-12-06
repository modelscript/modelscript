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
import { renderGtSuiteSchematicSvg } from "../diagram/index.js";
import { lintGtModel } from "../lints/index.js";
import { parseGtmModel } from "../parser/index.js";

type GtSuiteTabId = "schematic" | "parts" | "connections" | "lints";

export const GtSuitePanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const isInspectorMode = mode === "inspector";
  const [activeTab, setActiveTab] = useState<GtSuiteTabId>(() => (isInspectorMode ? "parts" : "schematic"));
  const effectiveTab: GtSuiteTabId = isInspectorMode && activeTab === "schematic" ? "parts" : activeTab;

  const computed = useMemo(() => {
    if (!code.trim()) {
      return { model: null, lints: [] as ReturnType<typeof lintGtModel>, error: undefined as string | undefined };
    }
    try {
      const model = parseGtmModel(code);
      const lints = lintGtModel(model);
      return { model, lints, error: undefined };
    } catch (err) {
      return { model: null, lints: [], error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.model?.title ||
    "GT-SUITE Powertrain & Thermal";

  const svg = useMemo(() => {
    if (!computed.model) return "";
    try {
      return renderGtSuiteSchematicSvg(computed.model);
    } catch {
      return "";
    }
  }, [computed.model]);

  const components = computed.model?.components ?? [];
  type ComponentRow = (typeof components)[number];

  const componentColumns = useMemo<PanelDataGridColumn<ComponentRow>[]>(
    () => [
      { key: "id", label: "Component", mono: true, sortValue: (p) => p.id, render: (p) => <strong>{p.id}</strong> },
      { key: "kind", label: "Template", mono: true, sortValue: (p) => p.kind, render: (p) => p.kind },
    ],
    [],
  );

  const connections = computed.model?.connections ?? [];
  type ConnectionRow = (typeof connections)[number];

  const connectionColumns = useMemo<PanelDataGridColumn<ConnectionRow>[]>(
    () => [
      {
        key: "from",
        label: "From",
        mono: true,
        sortValue: (cn) => `${cn.fromComponent}.${cn.fromPort}`,
        render: (cn) => `${cn.fromComponent}.${cn.fromPort}`,
      },
      {
        key: "to",
        label: "To",
        mono: true,
        sortValue: (cn) => `${cn.toComponent}.${cn.toPort}`,
        render: (cn) => `${cn.toComponent}.${cn.toPort}`,
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const parts = computed.model?.components?.length ?? 0;
    const conns = computed.model?.connections?.length ?? 0;
    return [
      { label: "Components", value: parts, tone: "info" },
      { label: "Connections", value: conns },
      { label: "Diagnostics", value: computed.lints.length, tone: computed.lints.length > 0 ? "warning" : "success" },
    ];
  }, [computed.model, computed.lints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="GT-SUITE 1D Powertrain & Thermal"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "GT-SUITE", tone: "info" }}
        actions={
          <>
            {effectiveTab === "schematic" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("gtsuite-schematic.svg", svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "gtsuite", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<GtSuiteTabId>
        activeTab={effectiveTab}
        onSelect={setActiveTab}
        tabs={
          isInspectorMode
            ? [
                { id: "parts", label: "Components", count: computed.model?.components?.length ?? 0 },
                { id: "connections", label: "Connections", count: computed.model?.connections?.length ?? 0 },
                { id: "lints", label: "Lints", count: computed.lints.length },
              ]
            : [
                { id: "schematic", label: "System Schematic" },
                { id: "parts", label: "Components", count: computed.model?.components?.length ?? 0 },
                { id: "connections", label: "Connections", count: computed.model?.connections?.length ?? 0 },
                { id: "lints", label: "Lints", count: computed.lints.length },
              ]
        }
      />

      {effectiveTab === "schematic" && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load a GT-SUITE (.gtm / .gtp) model to render the schematic."}
        />
      )}

      {effectiveTab === "parts" && (
        <PanelDataGrid
          rows={components}
          columns={componentColumns}
          rowKey={(p, idx) => `${p.id}-${idx}`}
          searchPlaceholder="Filter components by ID or template…"
          emptyMessage="No GT-SUITE components parsed."
        />
      )}

      {effectiveTab === "connections" && (
        <PanelDataGrid
          rows={connections}
          columns={connectionColumns}
          rowKey={(cn, idx) => `${cn.fromComponent}.${cn.fromPort}->${cn.toComponent}.${cn.toPort}-${idx}`}
          searchPlaceholder="Filter connections by component or port…"
          emptyMessage="No GT-SUITE connections parsed."
        />
      )}

      {effectiveTab === "lints" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
        >
          {computed.lints.length === 0 ? (
            <div style={{ color: "var(--ms-text-2)" }}>No GT-SUITE lint diagnostics.</div>
          ) : (
            computed.lints.map((d, idx) => {
              const clickable = Boolean(d.line && host.onRevealLine);
              return (
                <div
                  key={`${d.code}-${idx}`}
                  role={clickable ? "button" : undefined}
                  tabIndex={clickable ? 0 : undefined}
                  onClick={clickable ? () => host.onRevealLine?.(d.line!) : undefined}
                  onKeyDown={
                    clickable
                      ? (e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            host.onRevealLine?.(d.line!);
                          }
                        }
                      : undefined
                  }
                  style={{
                    padding: "7px 10px",
                    borderRadius: "6px",
                    background: "var(--ms-bg-alt)",
                    border: "1px solid var(--ms-border)",
                    cursor: clickable ? "pointer" : "default",
                  }}
                >
                  <span style={{ fontWeight: 600, fontFamily: "var(--ms-font-mono)", marginRight: "6px" }}>
                    [{d.code}]
                  </span>
                  <span>{d.message}</span>
                </div>
              );
            })
          )}
        </div>
      )}
    </PanelShell>
  );
};

export default GtSuitePanel;
