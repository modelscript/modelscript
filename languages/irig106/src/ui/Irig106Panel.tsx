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
import { renderIrig106CommutatorSvg } from "../diagram/index.js";
import { lintIrig106 } from "../lints/index.js";
import { parseIrig106 } from "../parser/tmats-parser.js";
import { irig106ToCsv, irig106ToXtce } from "../projections/index.js";
import { buildCommutatorGrid, evaluateConversion } from "../solver/index.js";

type Irig106TabId = "commutator" | "measurements" | "conversions" | "lints";

export const Irig106Panel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<Irig106TabId>("commutator");
  const [rawTestCount, setRawTestCount] = useState<number>(2048);

  const computed = useMemo(() => {
    if (!code.trim()) {
      return {
        model: null,
        grid: null,
        lints: [] as ReturnType<typeof lintIrig106>,
        error: undefined as string | undefined,
      };
    }
    try {
      const model = parseIrig106(code);
      const grid = buildCommutatorGrid(model);
      const lints = lintIrig106(model);
      return { model, grid, lints, error: undefined };
    } catch (err) {
      return { model: null, grid: null, lints: [], error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.model?.name ||
    "IRIG 106 TMATS Telemetry";

  const svg = useMemo(() => {
    if (!computed.grid) return "";
    try {
      return renderIrig106CommutatorSvg(computed.grid);
    } catch {
      return "";
    }
  }, [computed.grid]);

  const schedules = computed.grid?.schedules ?? [];
  type ScheduleRow = (typeof schedules)[number];

  const measurementColumns = useMemo<PanelDataGridColumn<ScheduleRow>[]>(
    () => [
      { key: "name", label: "Channel", mono: true, sortValue: (s) => s.name, render: (s) => <strong>{s.name}</strong> },
      {
        key: "words",
        label: "Words",
        mono: true,
        sortValue: (s) => s.wordPositions.join(", "),
        render: (s) => s.wordPositions.join(", ") || "—",
      },
      {
        key: "frames",
        label: "Frames",
        mono: true,
        sortValue: (s) => s.framePositions.join(", "),
        render: (s) => s.framePositions.join(", ") || "—",
      },
      {
        key: "commutationType",
        label: "Mode",
        mono: true,
        sortValue: (s) => s.commutationType,
        render: (s) => <span style={{ color: "var(--ms-text-2)" }}>{s.commutationType}</span>,
      },
      {
        key: "sampleRateHz",
        label: "Sample Rate",
        mono: true,
        align: "right",
        sortValue: (s) => s.sampleRateHz,
        render: (s) => `${s.sampleRateHz.toFixed(2)} Hz`,
      },
      {
        key: "nyquistBandwidthHz",
        label: "Nyquist BW",
        mono: true,
        align: "right",
        sortValue: (s) => s.nyquistBandwidthHz,
        render: (s) => `${s.nyquistBandwidthHz.toFixed(2)} Hz`,
      },
      {
        key: "engineeringUnits",
        label: "Units",
        mono: true,
        sortValue: (s) => s.engineeringUnits ?? "",
        render: (s) => <span style={{ color: "var(--ms-text-2)" }}>{s.engineeringUnits ?? "—"}</span>,
      },
    ],
    [],
  );

  const conversions = useMemo(() => Array.from(computed.model?.conversions.values() ?? []), [computed.model]);
  type ConversionRow = (typeof conversions)[number];

  const conversionColumns = useMemo<PanelDataGridColumn<ConversionRow>[]>(
    () => [
      {
        key: "measurementName",
        label: "DCN",
        mono: true,
        sortValue: (c) => c.measurementName,
        render: (c) => <strong>{c.measurementName}</strong>,
      },
      {
        key: "conversionType",
        label: "Type",
        mono: true,
        sortValue: (c) => c.conversionType,
        render: (c) => c.conversionType,
      },
      {
        key: "coefficients",
        label: "Coefficients / Rule",
        mono: true,
        sortValue: (c) => (c.coefficients.length > 0 ? `[${c.coefficients.join(", ")}]` : (c.derivedFormula ?? "")),
        render: (c) => (
          <span style={{ color: "var(--ms-text-2)" }}>
            {c.coefficients.length > 0 ? `[${c.coefficients.join(", ")}]` : (c.derivedFormula ?? "—")}
          </span>
        ),
      },
      {
        key: "eu",
        label: `EU @ x=${rawTestCount}`,
        mono: true,
        align: "right",
        sortValue: (c) => evaluateConversion(c, rawTestCount),
        render: (c) => <strong>{evaluateConversion(c, rawTestCount).toFixed(4)}</strong>,
      },
      {
        key: "engineeringUnits",
        label: "Units",
        mono: true,
        sortValue: (c) => c.engineeringUnits ?? "",
        render: (c) => <span style={{ color: "var(--ms-text-2)" }}>{c.engineeringUnits ?? "—"}</span>,
      },
    ],
    [rawTestCount],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const bitRate = computed.grid?.bitRateBps ?? 0;
    const bitRateLabel = bitRate >= 1e6 ? `${(bitRate / 1e6).toFixed(2)} Mbps` : `${(bitRate / 1e3).toFixed(1)} kbps`;
    const mfRate = computed.grid?.minorFrameRateHz ?? 0;
    const measCount = computed.grid?.schedules.length ?? 0;
    const util = computed.grid?.utilizationPercent ?? 0;
    const diagCount = computed.lints.length;
    return [
      { label: "Bit Rate", value: bitRateLabel, tone: "info" },
      { label: "Minor Frame", value: `${mfRate.toFixed(1)} Hz` },
      { label: "Channels", value: measCount },
      { label: "Utilization", value: `${util.toFixed(1)}%` },
      { label: "Diagnostics", value: diagCount, tone: diagCount > 0 ? "warning" : "success" },
    ];
  }, [computed.grid, computed.lints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="IRIG 106 Chapter 9 TMATS"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "TMATS", tone: "info" }}
        actions={
          <>
            {activeTab === "commutator" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("irig106-commutator.svg", svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {computed.model && host.exportFile && (
              <PanelButton
                onClick={() =>
                  host.exportFile?.("irig106-telemetry.xtce.xml", irig106ToXtce(computed.model!), "application/xml")
                }
              >
                Export XTCE
              </PanelButton>
            )}
            {computed.model && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("irig106-schedule.csv", irig106ToCsv(computed.model!), "text/csv")}
              >
                Export CSV
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "irig106", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<Irig106TabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "commutator", label: "PCM Commutator" },
          { id: "measurements", label: "Measurements", count: computed.grid?.schedules.length ?? 0 },
          { id: "conversions", label: "Conversions", count: computed.model?.conversions.size ?? 0 },
          { id: "lints", label: "Lints", count: computed.lints.length },
        ]}
      />

      {activeTab === "commutator" && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={
            computed.error ?? "Load an IRIG 106 Chapter 9 TMATS (.tmats / .tmt) file to inspect the PCM commutator."
          }
        />
      )}

      {activeTab === "measurements" && (
        <PanelDataGrid
          rows={schedules}
          columns={measurementColumns}
          rowKey={(s, idx) => `${s.name}-${idx}`}
          onRowClick={host.onRevealLine ? (s) => s.line && host.onRevealLine?.(s.line, s.name) : undefined}
          searchPlaceholder="Filter measurements by channel, mode, or units…"
          emptyMessage="No IRIG 106 TMATS measurement schedules parsed."
        />
      )}

      {activeTab === "conversions" && (
        <PanelDataGrid
          rows={conversions}
          columns={conversionColumns}
          rowKey={(c, idx) => `${c.measurementName}-${idx}`}
          onRowClick={host.onRevealLine ? (c) => c.line && host.onRevealLine?.(c.line, c.measurementName) : undefined}
          searchPlaceholder="Filter conversions by DCN, type, or units…"
          emptyMessage="No IRIG 106 data conversions defined."
          toolbarExtra={
            <label
              htmlFor="irig106-raw-input"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                fontSize: "11px",
                color: "var(--ms-text-2)",
              }}
            >
              Test Raw Counts (x):
              <input
                id="irig106-raw-input"
                type="number"
                value={rawTestCount}
                onChange={(e) => setRawTestCount(Number(e.target.value) || 0)}
                style={{
                  width: "84px",
                  padding: "3px 6px",
                  fontFamily: "var(--ms-font-mono)",
                  fontSize: "11px",
                  background: "var(--ms-bg-alt)",
                  color: "var(--ms-text-1)",
                  border: "1px solid var(--ms-border)",
                  borderRadius: "4px",
                }}
              />
            </label>
          }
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
            <div style={{ color: "var(--ms-text-2)" }}>No IRIG 106 TMATS diagnostics.</div>
          ) : (
            computed.lints.map((d, idx) => {
              const clickable = Boolean(d.line && host.onRevealLine);
              return (
                <div
                  key={`${d.code}-${idx}`}
                  role={clickable ? "button" : undefined}
                  tabIndex={clickable ? 0 : undefined}
                  onClick={clickable ? () => host.onRevealLine?.(d.line) : undefined}
                  onKeyDown={
                    clickable
                      ? (e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            host.onRevealLine?.(d.line);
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
                    [{d.code}] (L{d.line})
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

export default Irig106Panel;
