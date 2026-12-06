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
import { renderHdf4DiagramSvg } from "../diagram/index.js";
import { lintHdf4 } from "../lints/index.js";
import { parseHdf4Ddl } from "../parser/ddl-parser.js";
import { hdf4ToCsv, hdf4ToNetcdfCdl } from "../projections/index.js";
import { analyzeHdf4Document } from "../solver/index.js";
import { HDF4_DATA_TYPE_NAMES } from "../types.js";

type Hdf4TabId = "diagram" | "datasets" | "vgroups" | "projections" | "lints";

export const Hdf4Panel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const isInspectorMode = mode === "inspector";
  const [activeTab, setActiveTab] = useState<Hdf4TabId>(() => (isInspectorMode ? "datasets" : "diagram"));
  const effectiveTab: Hdf4TabId = isInspectorMode && activeTab === "diagram" ? "datasets" : activeTab;
  const [selectedSdsName, setSelectedSdsName] = useState<string>("");

  const computed = useMemo(() => {
    if (!code.trim()) {
      return {
        doc: null,
        analysis: null,
        lints: [] as ReturnType<typeof lintHdf4>,
        error: undefined as string | undefined,
      };
    }
    try {
      const doc = parseHdf4Ddl(code);
      const lints = lintHdf4(doc);
      const analysis = analyzeHdf4Document(doc);
      return { doc, analysis, lints, error: undefined };
    } catch (err) {
      return {
        doc: null,
        analysis: null,
        lints: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [code]);

  const effectiveSdsName =
    selectedSdsName && computed.doc?.sdsList.some((s) => s.name === selectedSdsName)
      ? selectedSdsName
      : (computed.doc?.sdsList[0]?.name ?? "");

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.doc?.name ||
    "NCSA HDF4 Scientific Container";

  const svg = useMemo(() => {
    if (!computed.doc) return "";
    try {
      return renderHdf4DiagramSvg(computed.doc, {
        sdsName: effectiveSdsName || undefined,
        colorMode: colorMode === "light" ? "light" : "dark",
      });
    } catch {
      return "";
    }
  }, [computed.doc, effectiveSdsName, colorMode]);

  const cdlText = useMemo(() => (computed.doc ? hdf4ToNetcdfCdl(computed.doc) : ""), [computed.doc]);
  const csvText = useMemo(
    () => (computed.doc ? hdf4ToCsv(computed.doc, effectiveSdsName || undefined) : ""),
    [computed.doc, effectiveSdsName],
  );

  const sdsList = computed.doc?.sdsList ?? [];
  type SdsRow = (typeof sdsList)[number];

  const datasetColumns = useMemo<PanelDataGridColumn<SdsRow>[]>(
    () => [
      {
        key: "name",
        label: "SDS Name",
        mono: true,
        sortValue: (s) => s.name,
        render: (s) => <strong>{s.name}</strong>,
      },
      {
        key: "dataType",
        label: "Type",
        mono: true,
        sortValue: (s) => String(HDF4_DATA_TYPE_NAMES[s.dataType] ?? s.dataType),
        render: (s) => HDF4_DATA_TYPE_NAMES[s.dataType] ?? s.dataType,
      },
      {
        key: "shape",
        label: "Shape",
        mono: true,
        sortValue: (s) => s.dims.map((d) => `${d.name}:${d.size}`).join(" x "),
        render: (s) => s.dims.map((d) => `${d.name}:${d.size}`).join(" x "),
      },
      {
        key: "min",
        label: "Min",
        mono: true,
        align: "right",
        sortValue: (s) => computed.analysis?.sdsStats[s.name]?.min ?? -Infinity,
        render: (s) => {
          const st = computed.analysis?.sdsStats[s.name];
          return st ? st.min.toFixed(3) : "—";
        },
      },
      {
        key: "max",
        label: "Max",
        mono: true,
        align: "right",
        sortValue: (s) => computed.analysis?.sdsStats[s.name]?.max ?? -Infinity,
        render: (s) => {
          const st = computed.analysis?.sdsStats[s.name];
          return st ? st.max.toFixed(3) : "—";
        },
      },
      {
        key: "mean",
        label: "Mean",
        mono: true,
        align: "right",
        sortValue: (s) => computed.analysis?.sdsStats[s.name]?.mean ?? -Infinity,
        render: (s) => {
          const st = computed.analysis?.sdsStats[s.name];
          return st ? st.mean.toFixed(3) : "—";
        },
      },
      {
        key: "std",
        label: "Std",
        mono: true,
        align: "right",
        sortValue: (s) => computed.analysis?.sdsStats[s.name]?.std ?? -Infinity,
        render: (s) => {
          const st = computed.analysis?.sdsStats[s.name];
          return st ? st.std.toFixed(3) : "—";
        },
      },
    ],
    [computed.analysis],
  );

  const vgroups = computed.doc?.vgroups ?? [];
  type VgroupRow = (typeof vgroups)[number];

  const vgroupColumns = useMemo<PanelDataGridColumn<VgroupRow>[]>(
    () => [
      {
        key: "name",
        label: "Vgroup",
        mono: true,
        sortValue: (vg) => vg.name,
        render: (vg) => <strong>{vg.name}</strong>,
      },
      {
        key: "vgroupClass",
        label: "Class",
        mono: true,
        sortValue: (vg) => vg.vgroupClass ?? "",
        render: (vg) => <span style={{ color: "var(--ms-text-2)" }}>{vg.vgroupClass ?? "—"}</span>,
      },
      { key: "ref", label: "Ref", mono: true, align: "right", sortValue: (vg) => vg.ref, render: (vg) => vg.ref },
      {
        key: "members",
        label: "Members",
        mono: true,
        sortValue: (vg) => vg.members.map((m) => `${m.kind}:${m.name}`).join(", "),
        render: (vg) => vg.members.map((m) => `${m.kind}:${m.name}`).join(", ") || "—",
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const sdsCount = computed.doc?.sdsList.length ?? 0;
    const vgCount = computed.doc?.vgroups.length ?? 0;
    const errCount = computed.lints.filter((d) => d.severity === "error").length;
    return [
      { label: "SDS Datasets", value: sdsCount, tone: "info" },
      { label: "Vgroups", value: vgCount },
      { label: "Elements", value: computed.analysis?.totalSdsElements ?? 0 },
      { label: "Errors", value: errCount, tone: errCount > 0 ? "danger" : "success" },
    ];
  }, [computed.doc, computed.analysis, computed.lints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="NCSA HDF4 / EOS-HDF Viewer"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "HDF4", tone: "info" }}
        actions={
          <>
            {effectiveTab === "diagram" && host.exportFile && (
              <PanelButton onClick={() => host.exportFile?.("hdf4-diagram.svg", svg, "image/svg+xml")} disabled={!svg}>
                Export SVG
              </PanelButton>
            )}
            {effectiveTab === "projections" && host.exportFile && (
              <PanelButton onClick={() => host.exportFile?.(`${title}.cdl`, cdlText, "text/plain")} disabled={!cdlText}>
                Export CDL
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "hdf4", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<Hdf4TabId>
        activeTab={effectiveTab}
        onSelect={setActiveTab}
        tabs={
          isInspectorMode
            ? [
                { id: "datasets", label: "SDS Datasets", count: computed.doc?.sdsList.length ?? 0 },
                { id: "vgroups", label: "Vgroups", count: computed.doc?.vgroups.length ?? 0 },
                { id: "projections", label: "NetCDF / CSV" },
                { id: "lints", label: "Lints", count: computed.lints.length },
              ]
            : [
                { id: "diagram", label: "Hierarchy & Heatmap" },
                { id: "datasets", label: "SDS Datasets", count: computed.doc?.sdsList.length ?? 0 },
                { id: "vgroups", label: "Vgroups", count: computed.doc?.vgroups.length ?? 0 },
                { id: "projections", label: "NetCDF / CSV" },
                { id: "lints", label: "Lints", count: computed.lints.length },
              ]
        }
      />

      {effectiveTab === "diagram" && (
        <div style={{ flex: 1, display: "flex", flexDirection: "column", minHeight: 0 }}>
          {computed.doc && computed.doc.sdsList.length > 1 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                padding: "6px 12px",
                borderBottom: "1px solid var(--ms-border)",
                fontSize: "11px",
              }}
            >
              <span style={{ color: "var(--ms-text-2)" }}>Heatmap SDS:</span>
              <select
                value={effectiveSdsName}
                onChange={(e) => setSelectedSdsName(e.target.value)}
                style={{
                  background: "var(--ms-bg-alt)",
                  color: "var(--ms-text-1)",
                  border: "1px solid var(--ms-border)",
                  borderRadius: "4px",
                  padding: "2px 6px",
                  fontSize: "11px",
                }}
              >
                {computed.doc.sdsList.map((s) => (
                  <option key={s.name} value={s.name}>
                    {s.name}
                  </option>
                ))}
              </select>
            </div>
          )}
          <PanelSvgStage
            svg={svg}
            onRevealLine={host.onRevealLine}
            emptyMessage={
              computed.error ?? "Load an HDF4 (.hdf / .h4 / .hdf4) DDL schema to inspect hierarchy and heatmap."
            }
          />
        </div>
      )}

      {effectiveTab === "datasets" && (
        <PanelDataGrid
          rows={sdsList}
          columns={datasetColumns}
          rowKey={(s, idx) => `${s.name}-${idx}`}
          onRowClick={(s) => {
            setSelectedSdsName(s.name);
            if (!isInspectorMode) {
              setActiveTab("diagram");
            }
            if (s.location?.line) host.onRevealLine?.(s.location.line, s.name);
          }}
          searchPlaceholder="Filter SDS datasets by name, type, or dimension…"
          emptyMessage="No HDF4 SDS datasets parsed."
        />
      )}

      {effectiveTab === "vgroups" && (
        <PanelDataGrid
          rows={vgroups}
          columns={vgroupColumns}
          rowKey={(vg, idx) => `${vg.name}-${idx}`}
          onRowClick={
            host.onRevealLine ? (vg) => vg.location?.line && host.onRevealLine?.(vg.location.line, vg.name) : undefined
          }
          searchPlaceholder="Filter Vgroups by name, class, or members…"
          emptyMessage="No HDF4 Vgroups parsed."
        />
      )}

      {effectiveTab === "projections" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "10px 12px",
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(260px, 1fr))",
            gap: "12px",
          }}
        >
          <div>
            <div style={{ fontSize: "11px", fontWeight: 600, marginBottom: "6px" }}>NetCDF CDL</div>
            <pre
              style={{
                margin: 0,
                padding: "8px",
                borderRadius: "6px",
                background: "var(--ms-bg-alt)",
                border: "1px solid var(--ms-border)",
                fontFamily: "var(--ms-font-mono)",
                fontSize: "10.5px",
                overflow: "auto",
              }}
            >
              {cdlText || "// No CDL output"}
            </pre>
          </div>
          <div>
            <div style={{ fontSize: "11px", fontWeight: 600, marginBottom: "6px" }}>
              CSV ({effectiveSdsName || "Dataset"})
            </div>
            <pre
              style={{
                margin: 0,
                padding: "8px",
                borderRadius: "6px",
                background: "var(--ms-bg-alt)",
                border: "1px solid var(--ms-border)",
                fontFamily: "var(--ms-font-mono)",
                fontSize: "10.5px",
                overflow: "auto",
              }}
            >
              {csvText || "# No CSV output"}
            </pre>
          </div>
        </div>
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
            <div style={{ color: "var(--ms-text-2)" }}>No HDF4 lint diagnostics.</div>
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

export default Hdf4Panel;
