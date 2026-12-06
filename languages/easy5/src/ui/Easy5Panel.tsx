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
import { renderEasy5SchematicSvg } from "../diagram/easy5-diagram.js";
import { lintEasy5 } from "../lints/index.js";
import { parseEasy5 } from "../parser/easy5-parser.js";

type Easy5TabId = "schematic" | "components" | "connections" | "lints";

export const Easy5Panel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const isInspectorMode = mode === "inspector";
  const [activeTab, setActiveTab] = useState<Easy5TabId>(() => (isInspectorMode ? "components" : "schematic"));
  const effectiveTab: Easy5TabId = isInspectorMode && activeTab === "schematic" ? "components" : activeTab;

  const computed = useMemo(() => {
    if (!code.trim()) {
      return { model: null, lints: [] as ReturnType<typeof lintEasy5>, error: undefined as string | undefined };
    }
    try {
      const model = parseEasy5(code);
      const lints = lintEasy5(model);
      return { model, lints, error: undefined };
    } catch (err) {
      return { model: null, lints: [], error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.model?.title ||
    "EASY5 Dynamic Control Model";

  const svg = useMemo(() => {
    if (!computed.model) return "";
    try {
      return renderEasy5SchematicSvg(computed.model);
    } catch {
      return "";
    }
  }, [computed.model]);

  const componentRows = useMemo(() => Array.from(computed.model?.components?.values() ?? []), [computed.model]);
  type ComponentRow = (typeof componentRows)[number];

  const componentColumns = useMemo<PanelDataGridColumn<ComponentRow>[]>(
    () => [
      { key: "id", label: "Instance", mono: true, sortValue: (c) => c.id, render: (c) => <strong>{c.id}</strong> },
      { key: "type", label: "Type", mono: true, sortValue: (c) => c.type, render: (c) => c.type },
      {
        key: "title",
        label: "Library",
        mono: true,
        sortValue: (c) => c.title ?? "gp",
        render: (c) => <span style={{ color: "var(--ms-text-2)" }}>{c.title ?? "gp"}</span>,
      },
    ],
    [],
  );

  const connectionRows = computed.model?.connections ?? [];
  type ConnectionRow = (typeof connectionRows)[number];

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
    const comps = computed.model?.components?.size ?? 0;
    const conns = computed.model?.connections?.length ?? 0;
    const diagCount = computed.lints.length;
    return [
      { label: "Components", value: comps, tone: "info" },
      { label: "Connections", value: conns },
      { label: "Diagnostics", value: diagCount, tone: diagCount > 0 ? "warning" : "success" },
    ];
  }, [computed.model, computed.lints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="EASY5 Schematic & Control"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "EASY5", tone: "info" }}
        actions={
          <>
            {effectiveTab === "schematic" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("easy5-schematic.svg", svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "easy5", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<Easy5TabId>
        activeTab={effectiveTab}
        onSelect={setActiveTab}
        tabs={
          isInspectorMode
            ? [
                { id: "components", label: "Components", count: computed.model?.components?.size ?? 0 },
                { id: "connections", label: "Connections", count: computed.model?.connections?.length ?? 0 },
                { id: "lints", label: "Lints", count: computed.lints.length },
              ]
            : [
                { id: "schematic", label: "Schematic" },
                { id: "components", label: "Components", count: computed.model?.components?.size ?? 0 },
                { id: "connections", label: "Connections", count: computed.model?.connections?.length ?? 0 },
                { id: "lints", label: "Lints", count: computed.lints.length },
              ]
        }
      />

      {effectiveTab === "schematic" && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load an EASY5 (.ez5 / .ezm) model to view its block schematic."}
        />
      )}

      {effectiveTab === "components" && (
        <PanelDataGrid
          rows={componentRows}
          columns={componentColumns}
          rowKey={(c, idx) => `${c.id}-${idx}`}
          onRowClick={host.onRevealLine ? (c) => c.line && host.onRevealLine?.(c.line, c.id) : undefined}
          searchPlaceholder="Filter components by instance, type, or library…"
          emptyMessage="No EASY5 components parsed."
        />
      )}

      {effectiveTab === "connections" && (
        <PanelDataGrid
          rows={connectionRows}
          columns={connectionColumns}
          rowKey={(cn, idx) => `${cn.fromComponent}.${cn.fromPort}->${cn.toComponent}.${cn.toPort}-${idx}`}
          onRowClick={host.onRevealLine ? (cn) => cn.line && host.onRevealLine?.(cn.line) : undefined}
          searchPlaceholder="Filter connections by source or target port…"
          emptyMessage="No EASY5 connections parsed."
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
            <div style={{ color: "var(--ms-text-2)" }}>No EASY5 lint diagnostics.</div>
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

export default Easy5Panel;
