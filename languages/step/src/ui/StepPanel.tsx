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
import { extractStepAssembly } from "../assembly-extractor.js";
import { extractStepPmiEntries, type StepPmiEntry } from "../diagram.js";

type StepTabId = "assembly" | "parts" | "relations" | "pmi";

export const StepPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<StepTabId>("assembly");

  const computed = useMemo(() => {
    if (!code.trim()) return { assembly: null, pmi: [] as StepPmiEntry[], error: undefined as string | undefined };
    try {
      return { assembly: extractStepAssembly(code), pmi: extractStepPmiEntries(code), error: undefined };
    } catch (err) {
      return { assembly: null, pmi: [] as StepPmiEntry[], error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const title = (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) || "ISO 10303 STEP AP242 Assembly";

  const parts = useMemo(() => Array.from(computed.assembly?.parts?.values() ?? []), [computed.assembly]);
  const relations = computed.assembly?.edges ?? [];
  const pmiEntries = computed.pmi;

  type PartRow = (typeof parts)[number];
  const partColumns = useMemo<PanelDataGridColumn<PartRow>[]>(
    () => [
      {
        key: "id",
        label: "Entity ID",
        mono: true,
        sortValue: (p) => String(p.id),
        render: (p) => <span style={{ color: "var(--ms-brand)" }}>{p.id}</span>,
      },
      { key: "name", label: "Product Name", sortValue: (p) => p.name, render: (p) => <strong>{p.name}</strong> },
      {
        key: "shapeId",
        label: "Shape Ref",
        mono: true,
        sortValue: (p) => p.shapeId ?? "",
        render: (p) => <span style={{ color: "var(--ms-text-2)" }}>{p.shapeId || "—"}</span>,
      },
    ],
    [],
  );

  const pmiColumns = useMemo<PanelDataGridColumn<StepPmiEntry>[]>(
    () => [
      {
        key: "id",
        label: "Entity ID",
        mono: true,
        sortValue: (row) => Number.parseInt(row.id.replace("#", ""), 10) || 0,
        render: (row) => <span style={{ color: "var(--ms-brand)" }}>{row.id}</span>,
      },
      {
        key: "type",
        label: "Type",
        mono: true,
        sortValue: (row) => row.type,
        render: (row) => <span>{row.type}</span>,
      },
      {
        key: "name",
        label: "Name",
        sortValue: (row) => row.name,
        render: (row) => <strong>{row.name}</strong>,
      },
      {
        key: "datumsAndValues",
        label: "Datums / Value",
        mono: true,
        sortValue: (row) => `${row.value ?? ""} ${row.referencedDatums.join(" ")}`,
        render: (row) => {
          const partsText: string[] = [];
          if (row.value) partsText.push(row.value);
          if (row.referencedDatums.length > 0 && row.category === "tolerance") {
            partsText.push(`[${row.referencedDatums.join(" | ")}]`);
          } else if (row.referencedIds.length > 0 && partsText.length === 0) {
            partsText.push(row.referencedIds.join(", "));
          }
          return <span style={{ color: "var(--ms-text-2)" }}>{partsText.join(" · ") || "—"}</span>;
        },
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(
    () => [
      { label: "Parts", value: parts.length, tone: "info" },
      { label: "Assembly Links", value: relations.length },
      { label: "Joints", value: computed.assembly?.joints?.length ?? 0 },
      { label: "PMI / GD&T", value: pmiEntries.length, tone: pmiEntries.length > 0 ? "success" : undefined },
    ],
    [parts.length, relations.length, computed.assembly, pmiEntries.length],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="ISO 10303-21 STEP CAD"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "STEP", tone: "info" }}
        actions={
          mode === "artifact" && host.openInModelScriptEditor && code ? (
            <PanelButton
              variant="primary"
              onClick={() => host.openInModelScriptEditor?.(code, dialect || "step", title)}
            >
              Open in Editor
            </PanelButton>
          ) : undefined
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<StepTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "assembly", label: "Assembly BOM", count: parts.length },
          { id: "relations", label: "NAUO Relations", count: relations.length },
          { id: "pmi", label: "PMI / GD&T", count: pmiEntries.length },
        ]}
      />

      {activeTab === "assembly" && (
        <PanelDataGrid
          rows={parts}
          columns={partColumns}
          rowKey={(p, idx) => `${p.id}-${idx}`}
          searchPlaceholder="Filter STEP products / parts…"
          emptyMessage={computed.error ?? "No STEP product parts parsed."}
        />
      )}

      {activeTab === "relations" && (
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
          {relations.length === 0 ? (
            <div style={{ padding: "28px 16px", textAlign: "center", color: "var(--ms-text-2)" }}>
              {computed.error ?? "No STEP NAUO assembly relations parsed."}
            </div>
          ) : (
            relations.map((rel, idx) => (
              <div
                key={idx}
                style={{
                  padding: "7px 10px",
                  borderRadius: "6px",
                  background: "var(--ms-bg-alt)",
                  border: "1px solid var(--ms-border)",
                  fontFamily: "var(--ms-font-mono)",
                }}
              >
                {rel.parentPartId} → {rel.childPartId}
              </div>
            ))
          )}
        </div>
      )}

      {activeTab === "pmi" && (
        <PanelDataGrid
          rows={pmiEntries}
          columns={pmiColumns}
          rowKey={(row, idx) => `${row.id}-${idx}`}
          searchPlaceholder="Filter DATUM_FEATURE / GD&T tolerances…"
          emptyMessage={computed.error ?? "No AP242 DATUM_FEATURE or geometric tolerance entities found."}
        />
      )}
    </PanelShell>
  );
};

export default StepPanel;
