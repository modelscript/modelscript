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
import { renderRocetsPidSvg } from "../diagram/index.js";
import { lintRocets } from "../lints/index.js";
import { parseRocetsDeck } from "../parser/deck-parser.js";

type RocetsTabId = "pid" | "modules" | "streams" | "lints";

export const RocetsPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<RocetsTabId>("pid");

  const computed = useMemo(() => {
    if (!code.trim()) {
      return { model: null, lints: [] as ReturnType<typeof lintRocets>, error: undefined as string | undefined };
    }
    try {
      const model = parseRocetsDeck(code);
      const lints = lintRocets(model);
      return { model, lints, error: undefined };
    } catch (err) {
      return { model: null, lints: [], error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.model?.title ||
    "ROCETS Propulsion Cycle";

  const svg = useMemo(() => {
    if (!computed.model) return "";
    try {
      return renderRocetsPidSvg(computed.model);
    } catch {
      return "";
    }
  }, [computed.model]);

  const modules = useMemo(() => Array.from(computed.model?.components?.values() ?? []), [computed.model]);
  const streams = computed.model?.connections ?? [];

  type ModuleRow = (typeof modules)[number];
  const moduleColumns = useMemo<PanelDataGridColumn<ModuleRow>[]>(
    () => [
      { key: "id", label: "Module", mono: true, sortValue: (m) => m.id, render: (m) => <strong>{m.id}</strong> },
      { key: "type", label: "Type", mono: true, sortValue: (m) => m.type, render: (m) => m.type },
    ],
    [],
  );

  type StreamRow = (typeof streams)[number];
  const streamColumns = useMemo<PanelDataGridColumn<StreamRow>[]>(
    () => [
      {
        key: "fromComponent",
        label: "From",
        mono: true,
        sortValue: (s) => s.fromComponent,
        render: (s) => s.fromComponent,
      },
      {
        key: "toComponent",
        label: "To",
        mono: true,
        sortValue: (s) => s.toComponent,
        render: (s) => s.toComponent,
      },
      {
        key: "fluid",
        label: "Fluid",
        mono: true,
        sortValue: (s) => s.fluid ?? "",
        render: (s) => <span style={{ color: "var(--ms-text-2)" }}>{s.fluid ?? "—"}</span>,
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const mods = computed.model?.components?.size ?? 0;
    const streams = computed.model?.connections?.length ?? 0;
    const diagCount = computed.lints.length;
    return [
      { label: "Modules", value: mods, tone: "info" },
      { label: "Fluid Streams", value: streams },
      { label: "Diagnostics", value: diagCount, tone: diagCount > 0 ? "warning" : "success" },
    ];
  }, [computed.model, computed.lints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="NASA ROCETS Propulsion"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "ROCETS", tone: "info" }}
        actions={
          <>
            {activeTab === "pid" && host.exportFile && (
              <PanelButton onClick={() => host.exportFile?.("rocets-pid.svg", svg, "image/svg+xml")} disabled={!svg}>
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "rocets", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<RocetsTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "pid", label: "Propulsion P&ID" },
          { id: "modules", label: "Modules", count: computed.model?.components?.size ?? 0 },
          { id: "streams", label: "Streams", count: computed.model?.connections?.length ?? 0 },
          { id: "lints", label: "Lints", count: computed.lints.length },
        ]}
      />

      {activeTab === "pid" && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load a ROCETS (.roc / .deck) propulsion deck to render the P&ID."}
        />
      )}

      {activeTab === "modules" && (
        <PanelDataGrid
          rows={modules}
          columns={moduleColumns}
          rowKey={(m, idx) => `${m.id}-${idx}`}
          onRowClick={
            host.onRevealLine && modules.some((m) => m.line)
              ? (m) => {
                  if (m.line) host.onRevealLine?.(m.line, m.id);
                }
              : undefined
          }
          searchPlaceholder="Filter ROCETS modules by ID or type…"
          emptyMessage={computed.error ?? "No ROCETS modules parsed."}
        />
      )}

      {activeTab === "streams" && (
        <PanelDataGrid
          rows={streams}
          columns={streamColumns}
          rowKey={(s, idx) => `${s.fromComponent}-${s.toComponent}-${idx}`}
          onRowClick={
            host.onRevealLine && streams.some((s) => s.line)
              ? (s) => {
                  if (s.line) host.onRevealLine?.(s.line, s.fromComponent);
                }
              : undefined
          }
          searchPlaceholder="Filter fluid streams by module or fluid…"
          emptyMessage={computed.error ?? "No fluid streams parsed."}
        />
      )}

      {activeTab === "lints" && (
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
            <div style={{ color: "var(--ms-text-2)" }}>No ROCETS lint diagnostics.</div>
          ) : (
            computed.lints.map((d, idx) => {
              const diagLine =
                d.line ??
                d.relatedInformation?.[0]?.line ??
                (d.componentId ? computed.model?.components?.get(d.componentId)?.line : undefined);
              return (
                <div
                  key={`${d.code}-${idx}`}
                  onClick={
                    diagLine && host.onRevealLine
                      ? () => host.onRevealLine?.(diagLine, d.componentId ?? d.id)
                      : undefined
                  }
                  style={{
                    padding: "7px 10px",
                    borderRadius: "6px",
                    background: "var(--ms-bg-alt)",
                    border: "1px solid var(--ms-border)",
                    cursor: diagLine && host.onRevealLine ? "pointer" : "default",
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

export default RocetsPanel;
