// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  PanelButton,
  PanelDataGrid,
  PanelKpiStrip,
  PanelShell,
  PanelTabBar,
  PanelToolbar,
  type LanguagePanelProps,
  type PanelDataGridColumn,
  type PanelKpiItem,
} from "@modelscript/design-tokens/panel";
import React, { useMemo, useState } from "react";
import {
  extractIfcSummary,
  type IfcSummary,
  type IfcSummaryElement,
  type IfcSummaryMepConnection,
  type IfcSummaryPropertySet,
  type IfcSummarySpatialNode,
} from "../diagram.js";

type IfcTabId = "spatial" | "elements" | "properties" | "mep";

export const IfcPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<IfcTabId>("spatial");

  const computed = useMemo<{ summary: IfcSummary | null; error?: string | undefined }>(() => {
    if (!code.trim()) return { summary: null };
    try {
      return { summary: extractIfcSummary(code) };
    } catch (err) {
      return { summary: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const summary = computed.summary;
  const title = (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) || "ISO 16739 IFC BIM Inspector";

  const spatialRows = summary?.spatialNodes ?? [];
  const elementRows = summary?.elements ?? [];
  const psetRows = summary?.propertySets ?? [];
  const mepSystems = summary?.mepSystems ?? [];
  const mepConnections = summary?.mepConnections ?? [];

  const spatialColumns = useMemo<PanelDataGridColumn<IfcSummarySpatialNode>[]>(
    () => [
      {
        key: "rawId",
        label: "Entity ID",
        mono: true,
        sortValue: (r) => r.id,
        render: (r) => <span style={{ color: "var(--ms-brand)" }}>{r.rawId}</span>,
      },
      {
        key: "ifcType",
        label: "IFC Class",
        mono: true,
        sortValue: (r) => r.ifcType,
        render: (r) => <span>{r.ifcType}</span>,
      },
      {
        key: "name",
        label: "Spatial Node",
        sortValue: (r) => r.name,
        render: (r) => (
          <span style={{ paddingLeft: `${r.depth * 14}px`, display: "inline-block" }}>
            {r.depth > 0 ? "↳ " : ""}
            <strong>{r.name}</strong>
          </span>
        ),
      },
      {
        key: "elevationM",
        label: "Elevation",
        align: "right",
        mono: true,
        sortValue: (r) => r.elevationM ?? -9999,
        render: (r) => (
          <span style={{ color: "var(--ms-text-2)" }}>
            {r.elevationM !== undefined ? `${r.elevationM.toFixed(2)} m` : "—"}
          </span>
        ),
      },
      {
        key: "containedCount",
        label: "Contained",
        align: "right",
        mono: true,
        sortValue: (r) => r.containedCount,
        render: (r) => <span>{r.containedCount}</span>,
      },
    ],
    [],
  );

  const elementColumns = useMemo<PanelDataGridColumn<IfcSummaryElement>[]>(
    () => [
      {
        key: "rawId",
        label: "Entity ID",
        mono: true,
        sortValue: (r) => r.id,
        render: (r) => <span style={{ color: "var(--ms-brand)" }}>{r.rawId}</span>,
      },
      {
        key: "category",
        label: "Domain",
        sortValue: (r) => r.category,
        render: (r) => <span style={{ color: "var(--ms-text-2)" }}>{r.category}</span>,
      },
      {
        key: "ifcType",
        label: "IFC Class",
        mono: true,
        sortValue: (r) => r.ifcType,
        render: (r) => <span>{r.ifcType}</span>,
      },
      {
        key: "name",
        label: "Name / Tag",
        sortValue: (r) => r.name,
        render: (r) => (
          <span>
            <strong>{r.name}</strong>
            {r.tag ? <span style={{ color: "var(--ms-text-2)", marginLeft: "6px" }}>[{r.tag}]</span> : null}
          </span>
        ),
      },
      {
        key: "storeyName",
        label: "Storey",
        sortValue: (r) => r.storeyName ?? "",
        render: (r) => <span style={{ color: "var(--ms-text-2)" }}>{r.storeyName || "—"}</span>,
      },
    ],
    [],
  );

  const propertyColumns = useMemo<PanelDataGridColumn<IfcSummaryPropertySet>[]>(
    () => [
      {
        key: "rawId",
        label: "Entity ID",
        mono: true,
        sortValue: (r) => r.id,
        render: (r) => <span style={{ color: "var(--ms-brand)" }}>{r.rawId}</span>,
      },
      {
        key: "kind",
        label: "Kind",
        mono: true,
        sortValue: (r) => r.kind,
        render: (r) => <span>{r.kind}</span>,
      },
      {
        key: "name",
        label: "Set Name",
        sortValue: (r) => r.name,
        render: (r) => <strong>{r.name}</strong>,
      },
      {
        key: "entries",
        label: "Properties / Quantities",
        sortValue: (r) => r.entries.map((e) => `${e.name}=${e.value}`).join("; "),
        render: (r) => (
          <span style={{ color: "var(--ms-text-2)", fontFamily: "var(--ms-font-mono)" }}>
            {r.entries.map((e) => `${e.name}: ${e.value}`).join(" · ") || "—"}
          </span>
        ),
      },
      {
        key: "ownerElements",
        label: "Assigned To",
        sortValue: (r) => r.ownerElements.join(", "),
        render: (r) => <span style={{ color: "var(--ms-text-2)" }}>{r.ownerElements.join(", ") || "—"}</span>,
      },
    ],
    [],
  );

  const mepColumns = useMemo<PanelDataGridColumn<IfcSummaryMepConnection>[]>(
    () => [
      {
        key: "rawId",
        label: "Rel ID",
        mono: true,
        sortValue: (r) => r.relId,
        render: (r) => <span style={{ color: "var(--ms-brand)" }}>{r.rawId}</span>,
      },
      {
        key: "systemName",
        label: "System",
        sortValue: (r) => r.systemName ?? "",
        render: (r) => <span>{r.systemName || "—"}</span>,
      },
      {
        key: "from",
        label: "Source Element / Port",
        sortValue: (r) => `${r.fromElementName} ${r.fromPortName}`,
        render: (r) => (
          <span>
            <strong>{r.fromElementName}</strong>{" "}
            <span style={{ color: "var(--ms-text-2)", fontFamily: "var(--ms-font-mono)" }}>
              ({r.fromPortName} · {r.fromFlow})
            </span>
          </span>
        ),
      },
      {
        key: "to",
        label: "Target Element / Port",
        sortValue: (r) => `${r.toElementName} ${r.toPortName}`,
        render: (r) => (
          <span>
            <strong>{r.toElementName}</strong>{" "}
            <span style={{ color: "var(--ms-text-2)", fontFamily: "var(--ms-font-mono)" }}>
              ({r.toPortName} · {r.toFlow})
            </span>
          </span>
        ),
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(
    () => [
      { label: "Schema", value: summary?.schema ?? "IFC4", tone: "info" },
      { label: "Storeys", value: summary?.storeys.length ?? 0 },
      { label: "Elements", value: elementRows.length, tone: "info" },
      { label: "Psets / Qtos", value: psetRows.length, tone: psetRows.length > 0 ? "success" : undefined },
      { label: "MEP Links", value: mepConnections.length },
    ],
    [summary, elementRows.length, psetRows.length, mepConnections.length],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={summary ? `${summary.fileName} · ${summary.entityCount} entities` : "ISO 16739 IFC BIM"}
        badge={
          computed.error ? { label: "Parse Error", tone: "danger" } : { label: summary?.schema || "IFC", tone: "info" }
        }
        actions={
          mode === "artifact" && host.openInModelScriptEditor && code ? (
            <PanelButton
              variant="primary"
              onClick={() => host.openInModelScriptEditor?.(code, dialect || "ifc", title)}
            >
              Open in Editor
            </PanelButton>
          ) : undefined
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<IfcTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "spatial", label: "Spatial Tree", count: spatialRows.length },
          { id: "elements", label: "Elements", count: elementRows.length },
          { id: "properties", label: "Properties & Qtos", count: psetRows.length },
          { id: "mep", label: "MEP Systems", count: mepSystems.length + mepConnections.length },
        ]}
      />

      {activeTab === "spatial" && (
        <PanelDataGrid
          rows={spatialRows}
          columns={spatialColumns}
          rowKey={(r, idx) => `${r.rawId}-${idx}`}
          searchPlaceholder="Filter IfcProject / Storey / Space…"
          emptyMessage={computed.error ?? "No IFC spatial hierarchy nodes parsed."}
        />
      )}

      {activeTab === "elements" && (
        <PanelDataGrid
          rows={elementRows}
          columns={elementColumns}
          rowKey={(r, idx) => `${r.rawId}-${idx}`}
          searchPlaceholder="Filter walls, slabs, doors, windows, MEP…"
          emptyMessage={computed.error ?? "No IFC building or MEP elements parsed."}
        />
      )}

      {activeTab === "properties" && (
        <PanelDataGrid
          rows={psetRows}
          columns={propertyColumns}
          rowKey={(r, idx) => `${r.rawId}-${idx}`}
          searchPlaceholder="Filter Pset_* / Qto_* property sets…"
          emptyMessage={computed.error ?? "No IFCPROPERTYSET or IFCELEMENTQUANTITY entities found."}
        />
      )}

      {activeTab === "mep" && (
        <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
          {mepSystems.length > 0 && (
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "8px",
                padding: "8px 12px",
                borderBottom: "1px solid var(--ms-border)",
                background: "var(--ms-bg-alt)",
              }}
            >
              {mepSystems.map((sys) => (
                <div
                  key={sys.rawId}
                  style={{
                    padding: "5px 10px",
                    borderRadius: "6px",
                    border: "1px solid var(--ms-border)",
                    background: "var(--ms-bg)",
                    fontSize: "12px",
                  }}
                >
                  <strong style={{ color: "var(--ms-brand)" }}>{sys.rawId}</strong> {sys.name}{" "}
                  <span style={{ color: "var(--ms-text-2)" }}>
                    ({sys.predefinedType ?? "SYSTEM"} · {sys.memberIds.length} members)
                  </span>
                </div>
              ))}
            </div>
          )}
          <PanelDataGrid
            rows={mepConnections}
            columns={mepColumns}
            rowKey={(r, idx) => `${r.rawId}-${idx}`}
            searchPlaceholder="Filter MEP port-to-port connections…"
            emptyMessage={computed.error ?? "No IFCRELCONNECTSPORTS MEP connections found."}
          />
        </div>
      )}
    </PanelShell>
  );
};

export default IfcPanel;
