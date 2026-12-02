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
import {
  renderDicomRtBevSvg,
  renderDicomRtDvhSvg,
  type DicomRtDocumentLike,
} from "@modelscript/diagram/dicom-rt-diagram-builder";
import React, { useMemo, useState } from "react";
import { parseDicomRt } from "../parser/index.js";

type DicomRtTabId = "bev" | "dvh" | "structures";

export const DicomRtPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  documentUri,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<DicomRtTabId>("bev");

  const computed = useMemo(() => {
    if (!code.trim()) return { doc: null, error: undefined as string | undefined };
    try {
      return { doc: parseDicomRt(code, documentUri), error: undefined };
    } catch (err) {
      return { doc: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [code, documentUri]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.doc?.planLabel ||
    "DICOM-RT Radiation Oncology Studio";

  const svg = useMemo(() => {
    if (!computed.doc) return "";
    try {
      const dLike = computed.doc as unknown as DicomRtDocumentLike;
      return activeTab === "dvh" ? renderDicomRtDvhSvg(dLike) : renderDicomRtBevSvg(dLike);
    } catch {
      return "";
    }
  }, [computed.doc, activeTab]);

  const structures = computed.doc?.structures ?? [];
  type StructureRow = (typeof structures)[number];

  const structureColumns = useMemo<PanelDataGridColumn<StructureRow>[]>(
    () => [
      {
        key: "name",
        label: "ROI Name",
        mono: true,
        sortValue: (s) => s.name,
        render: (s) => <strong>{s.name}</strong>,
      },
      {
        key: "interpretedType",
        label: "Type",
        mono: true,
        sortValue: (s) => s.interpretedType ?? "",
        render: (s) => <span style={{ color: "var(--ms-text-2)" }}>{s.interpretedType ?? "—"}</span>,
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(
    () => [
      { label: "Prescribed", value: computed.doc?.prescribedDoseGy ?? "—", unit: "Gy", tone: "info" },
      { label: "Fractions", value: computed.doc?.fractions ?? "—" },
      { label: "ROIs", value: computed.doc?.structures?.length ?? 0 },
      { label: "Beams", value: computed.doc?.beams?.length ?? 0 },
    ],
    [computed.doc],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="DICOM-RT Dosimetry & BEV"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "DICOM-RT", tone: "info" }}
        actions={
          <>
            {(activeTab === "bev" || activeTab === "dvh") && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.(`dicom-rt-${activeTab}.svg`, svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "dicom-rt", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<DicomRtTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "bev", label: "Beam's Eye View" },
          { id: "dvh", label: "Dose-Volume Histogram" },
          { id: "structures", label: "ROI Structures", count: computed.doc?.structures?.length ?? 0 },
        ]}
      />

      {(activeTab === "bev" || activeTab === "dvh") && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load a DICOM-RT (.dcm.json / .rtplan) plan."}
        />
      )}

      {activeTab === "structures" && (
        <PanelDataGrid
          rows={structures}
          columns={structureColumns}
          rowKey={(s, idx) => `${s.name}-${idx}`}
          onRowClick={
            host.onRevealLine ? (s) => s.range?.startLine && host.onRevealLine?.(s.range.startLine, s.name) : undefined
          }
          searchPlaceholder="Filter ROI structures by name or type…"
          emptyMessage="No DICOM-RT ROI structures parsed."
        />
      )}
    </PanelShell>
  );
};

export default DicomRtPanel;
