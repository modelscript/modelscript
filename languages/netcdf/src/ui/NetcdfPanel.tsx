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
import { renderNetcdfHeatmapSvg } from "../diagram/heatmap-svg.js";
import { lintNetcdf } from "../lints/index.js";
import { parseCdl } from "../parser/cdl-parser.js";
import { computeFieldStats, computeVariableShape, unpackVariableValues } from "../solver/field-ops.js";

type NetcdfTabId = "heatmap" | "dimensions" | "variables" | "globalAttributes" | "lints";

export const NetcdfPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<NetcdfTabId>("heatmap");
  const [selectedVar, setSelectedVar] = useState<string>("");
  const [sliceIndex, setSliceIndex] = useState<number>(0);

  const computed = useMemo(() => {
    if (!code.trim()) {
      return { dataset: null, lints: [] as ReturnType<typeof lintNetcdf>, error: undefined as string | undefined };
    }
    try {
      const dataset = parseCdl(code);
      const lints = lintNetcdf(dataset);
      return { dataset, lints, error: undefined };
    } catch (err) {
      return { dataset: null, lints: [], error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const numericVars = useMemo(
    () => (computed.dataset?.variables ?? []).filter((v) => v.type !== "char"),
    [computed.dataset],
  );

  const activeVarName = useMemo(() => {
    if (selectedVar && numericVars.some((v) => v.name === selectedVar)) {
      return selectedVar;
    }
    const dimNames = new Set((computed.dataset?.dimensions ?? []).map((d) => d.name));
    const gridVar = numericVars.find(
      (v) => v.dimensions.length >= 2 && !(v.dimensions.length === 1 && dimNames.has(v.name)),
    );
    return gridVar?.name ?? numericVars[0]?.name ?? "";
  }, [selectedVar, numericVars, computed.dataset]);

  const activeVar = useMemo(
    () => computed.dataset?.variables.find((v) => v.name === activeVarName),
    [computed.dataset, activeVarName],
  );

  const maxSliceIndex = useMemo(() => {
    if (!computed.dataset || !activeVar || activeVar.dimensions.length < 3) return 0;
    const shape = computeVariableShape(computed.dataset, activeVar);
    return Math.max(0, (shape[0] ?? 1) - 1);
  }, [computed.dataset, activeVar]);

  const safeSliceIndex = Math.min(sliceIndex, maxSliceIndex);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.dataset?.name ||
    "NetCDF Classic Dataset";

  const svg = useMemo(() => {
    if (!computed.dataset) return "";
    try {
      return renderNetcdfHeatmapSvg(computed.dataset, {
        variableName: activeVarName || undefined,
        sliceIndex: safeSliceIndex,
        colorMode: colorMode === "light" ? "light" : "dark",
      });
    } catch {
      return "";
    }
  }, [computed.dataset, activeVarName, safeSliceIndex, colorMode]);

  const dimensions = computed.dataset?.dimensions ?? [];
  const variables = computed.dataset?.variables ?? [];
  const globalAttributes = computed.dataset?.globalAttributes ?? [];

  type DimRow = (typeof dimensions)[number];
  const dimensionColumns = useMemo<PanelDataGridColumn<DimRow>[]>(
    () => [
      { key: "name", label: "Name", mono: true, sortValue: (d) => d.name, render: (d) => <strong>{d.name}</strong> },
      { key: "size", label: "Size", align: "right", mono: true, sortValue: (d) => d.size, render: (d) => d.size },
      {
        key: "kind",
        label: "Kind",
        mono: true,
        sortValue: (d) => (d.isUnlimited ? "UNLIMITED" : "Fixed"),
        render: (d) => <span style={{ color: "var(--ms-text-2)" }}>{d.isUnlimited ? "UNLIMITED" : "Fixed"}</span>,
      },
    ],
    [],
  );

  const variableRows = useMemo(
    () =>
      variables.map((v) => {
        const unitsAttr = v.attributes.find((a) => a.name === "units");
        const stats = v.type !== "char" ? computeFieldStats(unpackVariableValues(v)) : null;
        const rangeStr = stats && stats.validCount > 0 ? `${stats.min.toFixed(2)} .. ${stats.max.toFixed(2)}` : "—";
        return {
          ...v,
          unitsText: unitsAttr ? String(unitsAttr.value) : "—",
          rangeStr,
        };
      }),
    [variables],
  );

  type VarRow = (typeof variableRows)[number];
  const variableColumns = useMemo<PanelDataGridColumn<VarRow>[]>(
    () => [
      { key: "name", label: "Name", mono: true, sortValue: (v) => v.name, render: (v) => <strong>{v.name}</strong> },
      { key: "type", label: "Type", mono: true, sortValue: (v) => v.type, render: (v) => v.type },
      {
        key: "shape",
        label: "Shape",
        mono: true,
        sortValue: (v) => `(${v.dimensions.join(", ")})`,
        render: (v) => `(${v.dimensions.join(", ")})`,
      },
      {
        key: "unitsText",
        label: "Units",
        mono: true,
        sortValue: (v) => v.unitsText,
        render: (v) => <span style={{ color: "var(--ms-text-2)" }}>{v.unitsText}</span>,
      },
      {
        key: "rangeStr",
        label: "Min / Max",
        mono: true,
        sortValue: (v) => v.rangeStr,
        render: (v) => <span style={{ color: "var(--ms-text-2)" }}>{v.rangeStr}</span>,
      },
    ],
    [],
  );

  type GlobalAttrRow = (typeof globalAttributes)[number];
  const globalAttrColumns = useMemo<PanelDataGridColumn<GlobalAttrRow>[]>(
    () => [
      {
        key: "name",
        label: "Attribute",
        mono: true,
        sortValue: (ga) => ga.name,
        render: (ga) => <strong>:{ga.name}</strong>,
      },
      {
        key: "value",
        label: "Value",
        mono: true,
        sortValue: (ga) => (Array.isArray(ga.value) ? ga.value.join(", ") : String(ga.value)),
        render: (ga) => (
          <span style={{ color: "var(--ms-text-2)" }}>
            {Array.isArray(ga.value) ? ga.value.join(", ") : String(ga.value)}
          </span>
        ),
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const dimCount = computed.dataset?.dimensions.length ?? 0;
    const varCount = computed.dataset?.variables.length ?? 0;
    const attrCount = computed.dataset?.globalAttributes.length ?? 0;
    const diagCount = computed.lints.length;
    return [
      { label: "Dimensions", value: dimCount, tone: "info" },
      { label: "Variables", value: varCount },
      { label: "Global Attrs", value: attrCount },
      { label: "Diagnostics", value: diagCount, tone: diagCount > 0 ? "warning" : "success" },
    ];
  }, [computed.dataset, computed.lints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="Unidata NetCDF Classic & CDL"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "NetCDF", tone: "info" }}
        actions={
          <>
            {activeTab === "heatmap" && numericVars.length > 0 && (
              <select
                aria-label="Select NetCDF variable"
                value={activeVarName}
                onChange={(e) => {
                  setSelectedVar(e.target.value);
                  setSliceIndex(0);
                }}
                style={{
                  fontSize: "11px",
                  padding: "3px 6px",
                  borderRadius: "4px",
                  border: "1px solid var(--ms-border)",
                  background: "var(--ms-bg-alt)",
                  color: "var(--ms-text)",
                  fontFamily: "var(--ms-font-mono)",
                }}
              >
                {numericVars.map((v) => (
                  <option key={v.name} value={v.name}>
                    {v.name} ({v.type})
                  </option>
                ))}
              </select>
            )}
            {activeTab === "heatmap" && maxSliceIndex > 0 && (
              <select
                aria-label="Select leading-axis slice"
                value={safeSliceIndex}
                onChange={(e) => setSliceIndex(Number(e.target.value))}
                style={{
                  fontSize: "11px",
                  padding: "3px 6px",
                  borderRadius: "4px",
                  border: "1px solid var(--ms-border)",
                  background: "var(--ms-bg-alt)",
                  color: "var(--ms-text)",
                  fontFamily: "var(--ms-font-mono)",
                }}
              >
                {Array.from({ length: maxSliceIndex + 1 }, (_, i) => (
                  <option key={i} value={i}>
                    slice {i}
                  </option>
                ))}
              </select>
            )}
            {activeTab === "heatmap" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.(`${title}-heatmap.svg`, svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "netcdf", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<NetcdfTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "heatmap", label: "2D Heatmap" },
          { id: "dimensions", label: "Dimensions", count: dimensions.length },
          { id: "variables", label: "Variables", count: variables.length },
          { id: "globalAttributes", label: "Global Attributes", count: globalAttributes.length },
          { id: "lints", label: "Lints", count: computed.lints.length },
        ]}
      />

      {activeTab === "heatmap" && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load a NetCDF CDL (.cdl) dataset to render the 2D field heatmap."}
        />
      )}

      {activeTab === "dimensions" && (
        <PanelDataGrid
          rows={dimensions}
          columns={dimensionColumns}
          rowKey={(d, idx) => `${d.name}-${idx}`}
          onRowClick={
            host.onRevealLine && dimensions.some((d) => d.line)
              ? (d) => {
                  if (d.line) host.onRevealLine?.(d.line, d.name);
                }
              : undefined
          }
          searchPlaceholder="Filter NetCDF dimensions by name or kind…"
          emptyMessage={computed.error ?? "No NetCDF dimensions parsed."}
        />
      )}

      {activeTab === "variables" && (
        <PanelDataGrid
          rows={variableRows}
          columns={variableColumns}
          rowKey={(v, idx) => `${v.name}-${idx}`}
          onRowClick={
            host.onRevealLine && variableRows.some((v) => v.line)
              ? (v) => {
                  if (v.line) host.onRevealLine?.(v.line, v.name);
                }
              : undefined
          }
          searchPlaceholder="Filter NetCDF variables by name, type, or units…"
          emptyMessage={computed.error ?? "No NetCDF variables parsed."}
        />
      )}

      {activeTab === "globalAttributes" && (
        <PanelDataGrid
          rows={globalAttributes}
          columns={globalAttrColumns}
          rowKey={(ga, idx) => `${ga.name}-${idx}`}
          onRowClick={
            host.onRevealLine && globalAttributes.some((ga) => ga.line)
              ? (ga) => {
                  if (ga.line) host.onRevealLine?.(ga.line, ga.name);
                }
              : undefined
          }
          searchPlaceholder="Filter NetCDF global attributes by name or value…"
          emptyMessage={computed.error ?? "No NetCDF global attributes parsed."}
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
            <div style={{ color: "var(--ms-text-2)" }}>No NetCDF / CF-1.x lint diagnostics.</div>
          ) : (
            computed.lints.map((d, idx) => (
              <div
                key={`${d.code}-${idx}`}
                onClick={() => {
                  if (d.line && host.onRevealLine) host.onRevealLine(d.line);
                }}
                style={{
                  padding: "7px 10px",
                  borderRadius: "6px",
                  background: "var(--ms-bg-alt)",
                  border: "1px solid var(--ms-border)",
                  cursor: d.line && host.onRevealLine ? "pointer" : "default",
                }}
              >
                <span style={{ fontWeight: 600, fontFamily: "var(--ms-font-mono)", marginRight: "6px" }}>
                  [{d.code}]
                </span>
                <span>{d.message}</span>
              </div>
            ))
          )}
        </div>
      )}
    </PanelShell>
  );
};

export default NetcdfPanel;
